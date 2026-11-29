import {observationSources} from './monitoring.js';
import {retailerNames} from './basket-display.js';
import {purchaseCatalogNotice} from 'drogasil-cli/retailer-workflows';

function describeCard(card, disputed) {
  const name = card.name || 'Produto consultado';
  const sizes = [card.pack ?? card.packs ?? []].flat().filter(Boolean);
  let description;
  if (card.packConflict) {
    description = purchaseCatalogNotice({presentationIssues:[
      {status:'conflicting_bottle_volume', name, ...card.packConflict},
    ]});
  } else {
    const size = sizes.length ? 'embalagem publicada de ' + sizes.join(' / ') : 'tamanho da embalagem não informado';
    description = name + ' — ' + size + '.';
  }
  if (disputed && (!card.packConflict || card.manufacturerClaims?.length))
    description += ' A correspondência com o produto pedido está por confirmar.';
  return description + (card.source ? ' [Ficha do produto](' + card.source + ')' : '');
}

function sizeAtRetailer(row) {
  if (!row || row.status === 'source_failed') return 'A consulta à ficha falhou.';
  const lines = [
    ...(row.products ?? []).map(card => describeCard(card, false)),
    ...(row.unconfirmedProducts ?? []).map(card => describeCard(card, true)),
  ];
  if (row.issues?.length) lines.push('A consulta ao catálogo ficou incompleta.');
  if (lines.length) return lines.join('\n');
  if (['no_match','no_reference','unknown_sku'].includes(row.status)) return 'Nenhuma apresentação encontrada na consulta.';
  if (row.status === 'ambiguous') return 'O nome admite mais de uma interpretação. ' +
    (row.nameCandidates ?? row.ingredientCandidates ?? []).join(', ');
  return 'O tamanho da embalagem ficou sem confirmação nesta consulta.';
}

export function packSizeReply(data, queries) {
  const groups = data.retailerId ? [data] : data.results;
  const answers = queries.map((query, index) => {
    const lines = groups.map(group => '**' + retailerNames[group.retailerId] + '** — ' +
      sizeAtRetailer(group.results?.[index]));
    if (queries.length > 1) lines.unshift(/^\d+$/.test(query) ? 'Produto ' + (index + 1) : query);
    return lines.join('\n\n');
  });
  const reply = answers.join('\n\n');
  const structuredContent = {focus:'pack', reply};
  observationSources.set(structuredContent, data);
  return {content:[{type:'text', text:reply}], structuredContent};
}
