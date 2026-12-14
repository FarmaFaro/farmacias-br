import {createInterface} from 'node:readline/promises';
import {numberedOffers, describePickupStop} from 'paguemenos-cli/pickup-plans';
import {readGenericPreferences} from 'paguemenos-cli/runner';
import {selectAlternative} from 'drogasil-cli/cli-name-confirmation';
import {purchaseCatalogNotice, renderPurchase} from 'drogasil-cli/retailer-workflows';
import {currency, itineraryText, retailerNames} from '../src/basket-display.js';
import {request} from '../src/index.js';

async function terminalQuestion(question) {
  const input = createInterface({input:process.stdin,output:process.stdout});
  try { return (await input.question(question)).trim(); }
  finally { input.close(); }
}

function pickFromTables(items,tables,answer) {
  const chosen = new Map();
  for (const code of answer.toUpperCase().split(/[,\s]+/).filter(Boolean)) {
    const index = tables.findIndex(t => t.rows.some(row => row.option === code));
    if (index < 0 || chosen.has(index)) throw Error('Escolha inválida ou repetida: '+code);
    chosen.set(index,tables[index].rows.find(row => row.option === code));
  }
  return items.map((line,index) => {
    const offer = chosen.get(index);
    if (!offer) return line;
    const {selectedSku,selectedSkus,sellers,...item} = line;
    const {retailerId,sku,sellerId} = offer;
    return {...item,chosenRetailer:retailerId,selectedSkus:{[retailerId]:sku},
      ...(sellerId && {sellers:{[retailerId]:sellerId}})};
  });
}

function showResult(data,args,output) {
  const groups = data.results ?? [{...data,retailerId:args.retailer}];
  const native = groups.length === 1 && groups[0].retailerId === 'drogasil' && groups[0];
  if (native?.tables && native.plans && !data.crossRetailerPlans && !native.pickupPlans) {
    output.log(renderPurchase(native));
    return native.tables.map(t=>({...t,rows:(t.rows ?? []).filter(r=>r.option).map(r=>({...r,retailerId:'drogasil'}))}));
  }
  const tables = data.optionTables ?? numberedOffers(groups,args.items);
  for (const [i,table] of tables.entries()) {
    const title = /^\d+$/.test(table.query) ? 'Produto solicitado' : table.query;
    output.log(table.label+' · '+title);
    const rows = table.rows.map(r => ({
      '#':r.option, Medicamento:r.name, Tipo:r.type ?? 'Não informado', Rede:retailerNames[r.retailerId],
      Farmácia:describePickupStop(r.store), 'Distância (km)':r.store.distanceKm ?? 'A confirmar',
      'Preço de referência':r.unitPriceBRL == null ? 'A confirmar' : currency.format(r.unitPriceBRL),
      'Qtd. em estoque':r.reportedStock ?? 'A confirmar',
    }));
    if (rows.length === 1 && tables.length === 1 && args.items[i].includeGenerics === false) {
      const [r] = table.rows;
      const distance = Number.isFinite(r.store.distanceKm) ? r.store.distanceKm.toLocaleString('pt-BR')+' km' : 'distância a confirmar';
      const quantity = r.reportedStock == null ? 'retirada confirmada para '+r.packs+' caixa(s)' : r.reportedStock+' em estoque';
      output.log([r.name,r.type ?? 'Não informado',retailerNames[r.retailerId],describePickupStop(r.store),distance,
        rows[0]['Preço de referência'],quantity].join(' · '));
    } else if (rows.length) output.table(rows);
    if (table.rows.some(r=>r.evidence === 'quoted_pickup')) output.log('O site ofereceu retirada da quantidade pedida. O saldo físico dessas ofertas ficou sem confirmação.');
    if (table.rows.some(r=>!r.closestConfirmed)) output.log('A filial mais próxima ficou sem confirmação.');
    for (const group of groups) {
      const t = (group.checkout?.tables ?? group.tables)?.[i];
      if (group.status === 'source_failed') { output.log(retailerNames[group.retailerId]+' — a consulta falhou.'); continue; }
      if (!t || t.status === 'selected_at_other_retailer') continue;
      for (const [field,note] of [['unavailable','sem estoque suficiente'],['unknown','estoque a confirmar'],['failed','consulta ao estoque falhou']]) {
        const names = (t[field] ?? []).map(row=>row.name).filter(Boolean);
        if (names.length) output.log(retailerNames[group.retailerId]+' — '+note+': '+names.join(', '));
      }
      const note = t.status === 'selected_offer_unavailable' ? 'O vendedor deixou de oferecer a caixa escolhida.' : purchaseCatalogNotice(t);
      if (note) output.log(retailerNames[group.retailerId]+' — '+note);
    }
    if (!rows.length) output.log('Nenhuma opção de retirada ou estoque confirmada para este item.');
  }
  const basket = data.crossRetailerPlans ?? data.pickupPlans ?? (groups.length === 1 && groups[0].pickupPlans);
  const itinerary = itineraryText(basket);
  if (itinerary) output.log(itinerary);
  return tables;
}

export async function runTerminalPlan(args,{lookup = params=>request('plan',params),
  suggest = params=>request('suggest',params),ask=terminalQuestion,output=console}={}) {
  let result = await lookup(args);
  while (result.status === 'needs_name_confirmation') {
    if (result.confirmation) {
      const c = result.confirmation;
      const answer = (await ask(c.question+' (sim/não) ')).toLowerCase();
      if (answer === 'sim') args = c.onYes;
      else if (answer === 'não' || answer === 'nao') {
        const other = await suggest(c.onNo);
        if (other.status === 'source_failed') output.log('A consulta de outros nomes falhou.');
        if (other.status === 'partial') output.log('Parte das redes não respondeu.');
        const options = other.alternatives ?? [];
        if (!options.length) { output.log('Informe outro trecho do nome.'); return; }
        const name = await selectAlternative(options.map(option=>option.term), ask);
        if (!name) return;
        args = options.find(option=>option.term === name).onSelect;
      } else return;
    } else {
      const choice = result.nameChoice;
      const answer = await ask(choice.question+' '+choice.options.map((o,i)=>(i+1)+'. '+o.term).join(' / ')+' ');
      const option = choice.options.find((o,i)=>answer===String(i+1) || answer.toLowerCase()===o.term.toLowerCase());
      if (!option) return;
      args = option.onSelect;
    }
    result = await lookup(args);
  }
  if (result.status === 'needs_generic_preference') {
    const items = await readGenericPreferences(args.items,result.pendingBrandItems ?? result.pendingBrands,ask);
    if (!items) return;
    args = {...args,items};
    result = await lookup(args);
  }
  if (result.question || result.nameChoice) { output.log(result.question ?? result.nameChoice.question); return; }
  const tables = showResult(result,args,output);
  if (result.coverage?.canExpand && !args.expandSearch) {
    const coverage = result.coverage;
    const radius = Number.isFinite(coverage.radiusKm) ? ', até '+coverage.radiusKm.toLocaleString('pt-BR')+' km' : '';
    const answer = await ask('Estoque zero nas '+coverage.checkedStores+' filiais consultadas'+radius+'. Quer ampliar para até 25 km? ');
    if (answer.toLowerCase() === 'sim') {
      const expanded = await lookup({...args,expandSearch:true});
      showResult(expanded,args,output);
      const wider = expanded.expandedSearch ?? expanded.purchase?.expandedSearch;
      if (wider?.stores?.length) {
        for (const store of wider.stores) output.log([retailerNames[store.retailerId ?? args.retailer],describePickupStop(store),
          store.distanceKm?.toLocaleString('pt-BR')+' km',store.phone].filter(Boolean).join(' · '));
        output.log('Ligue para a filial antes de sair para confirmar a disponibilidade.');
      }
    }
    return;
  }
  if (!tables.some(t => t.rows.length > 1)) return;
  const answer = await ask('Alguma preferência? Responda com as opções, como A2, B1, ou pressione Enter para manter o plano. ');
  if (!answer || answer.toLowerCase() === 'sem preferência') return;
  const next = {...args,items:pickFromTables(args.items,tables,answer)};
  showResult(await lookup(next),next,output);
}
