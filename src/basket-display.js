import {describePickupEstimate} from 'paguemenos-cli/fulfillment-timing';
import {describeUnfilled, describePickupStop, describePlanDifference} from 'paguemenos-cli/pickup-plans';
import {describeDistance} from './distance/text.js';

export const currency = new Intl.NumberFormat('pt-BR',{style:'currency',currency:'BRL'});
export const retailerNames = {drogasil:'Drogasil',paguemenos:'Pague Menos',drogariasaopaulo:'Drogaria São Paulo'};

export function itineraryText(result, defaultRetailer) {
  const partial = result?.partialBasket;
  const itinerary = partial ?? result;
  if (!partial && !itinerary?.plans?.length) return null;
  const text = [partial ? 'Cesta parcial. Itens confirmados: '+partial.filledCount+' de '+partial.requestedCount+'.' :
    'Cesta completa. As filiais aparecem na ordem de visita.'];
  const scope = result.searchLimited || result.lookupFailures?.length || result.stockIncomplete || result.priceIncomplete ? 'entre as combinações verificadas' : 'entre as lojas consultadas';
  for (const p of itinerary.plans) {
    const cost = Number.isFinite(p.totalBRL) ? 'subtotal estimado de ' + currency.format(p.totalBRL) : 'subtotal a confirmar';
    const km = Number.isFinite(p.roundTripKm) ? p.roundTripKm.toLocaleString('pt-BR',{maximumFractionDigits:2}) +
      ' km de ida e volta em linha reta' : 'distância total a confirmar';
    const title = {both:'Menos lojas e menor preço estimado',fewest_stores:'Menos lojas',lowest_price:'Menor preço estimado'}[p.objective];
    text.push(title + ' ' + scope + '. ' + p.stopCount + (p.stopCount === 1 ? ' loja, ' : ' lojas, ') + cost + ', ' + km + '.');
    for (const [i,stop] of p.stops.entries()) {
      const chain = retailerNames[stop.retailerId ?? defaultRetailer];
      const branch = describePickupStop(stop);
      const label = branch.toLocaleLowerCase('pt-BR').startsWith(chain.toLocaleLowerCase('pt-BR')) ?
        branch : [chain, branch].filter(Boolean).join(' — ');
      const distance = describeDistance(stop.distance);
      text.push((i+1) + '. ' + label + (distance ? ' (' + distance + ')' : ''));
      for (const pick of stop.pickups) {
        const price = Number.isFinite(pick.unitPriceBRL) ? currency.format(pick.unitPriceBRL) : 'preço a confirmar';
        const evidence = pick.evidence === 'quoted_pickup' ? 'retirada oferecida para a quantidade pedida' :
          pick.reportedStock + ' em estoque na filial, preço de referência';
        const estimate = pick.evidence === 'quoted_pickup' && describePickupEstimate(pick);
        text.push('   ' + pick.packs + ' × ' + pick.name + ' · ' + (pick.type || 'Não informado') + ' · ' + price + ' · ' + evidence +
          (estimate ? ' · previsão de retirada: '+estimate : '') + '.');
      }
    }
    for (const line of p.unfilled ?? []) text.push('Pendente: '+describeUnfilled(line));
  }
  for (const line of partial?.unfilled ?? []) text.push('Pendente: '+describeUnfilled(line));
  if (itinerary.comparison) text.push(describePlanDifference(itinerary.comparison));
  if (result.searchLimited) text.push('Outras combinações ficaram sem avaliação. Estes são os melhores roteiros entre os que conferi.');
  if (result.lookupFailures?.length) text.push('Algumas consultas de retirada ficaram sem confirmação.');
  return text.join('\n');
}
