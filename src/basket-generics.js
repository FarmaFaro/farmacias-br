// The name search establishes equivalence. A later stock check can change
// availability without changing the identity of a verified generic.
function outcomeAtRetailer(result, item, index) {
  const retailer = result.retailerId;
  if (item.selectedSku || item.selectedSkus?.[retailer] || /^\d+$/.test(item.query)) {
    return {retailer, status:'selected_pack'};
  }
  const table = (result.checkout?.tables ?? result.tables ?? result.purchase?.tables)?.[index];
  if (!table) return {retailer, status: result.status === 'source_failed' ? 'lookup_failed' : 'unconfirmed'};

  const status = result.planningScope === 'one_pack_alternatives'
    ? (result.quoteStatus ?? table.status) : table.status;
  const ambiguous = ['ambiguous','choose_reference','choose_manufacturer','presentation_options'].includes(status);
  if (ambiguous) return {retailer, status:'needs_choice'};
  if (['catalog_lookup_failed','lookup_failed','source_failed'].includes(status)) return {retailer, status:'lookup_failed'};
  if (status === 'incomplete_presentation') {
    return {retailer, status, ...(table.missingFields?.length && {missingFields:table.missingFields})};
  }
  if (table.registeredPresentation && table.comparisonOptions?.length) return {retailer, status:'comparison_only'};

  const products = (table.choices ?? [
    ...(table.rows ?? []), ...(table.unavailable ?? []), ...(table.unknown ?? []), ...(table.failed ?? []),
  ]).filter(p => p.type === 'Genérico' && (p.role === 'generic' ||
    (status === 'matches' && p.role == null && Array.isArray(table.requestedBrandSkus) &&
      !table.requestedBrandSkus.includes(String(p.sku)))));
  const names = [...new Set(products.map(p => p.name).filter(Boolean))];
  if (status === 'partial') return {retailer, status:'partial', names};
  if (names.length) return {retailer, status:'verified', names};
  if (status === 'no_reference' || status === 'requested_brand_not_found') return {retailer, status:'no_reference'};
  if (status === 'no_match' || (status === 'matches' && table.matchBasis !== 'direct_requested_pack')) {
    return {retailer, status:'no_verified_generic'};
  }
  return {retailer, status:'unconfirmed'};
}

export function basketGenericOutcomes(data, items, selectedRetailer) {
  const results = data.results ?? [{...data, retailerId:data.retailerId ?? selectedRetailer}];
  if (!results.length || data.pendingBrands || data.nameChoice) return [];
  return items.flatMap((item, index) => item.includeGenerics === true ? [{
    item:index, query:/^\d+$/.test(item.query) ? 'Item '+(index+1) : item.query,
    retailers:results.filter(result => !item.chosenRetailer || result.retailerId === item.chosenRetailer).map(result => outcomeAtRetailer(result, item, index)),
  }] : []);
}

const descriptions = {
  selected_pack:'consulta limitada à caixa escolhida',
  incomplete_presentation:'faltam dados da apresentação para confirmar a equivalência',
  no_verified_generic:'nenhum genérico equivalente confirmado nesta busca',
  lookup_failed:'a consulta falhou e a equivalência ficou sem confirmação',
  partial:'a consulta foi parcial',
  needs_choice:'é preciso esclarecer a apresentação ou o fabricante',
  comparison_only:'há ofertas separadas para comparação com a marca',
  no_reference:'a apresentação de referência ficou sem confirmação',
  unconfirmed:'a equivalência ficou sem confirmação',
  verified:'genéricos equivalentes identificados no catálogo',
};

const fieldNames = {
  dosage_form:'forma farmacêutica', strength:'concentração', release:'tipo de liberação',
  pack_size:'embalagem', active_ingredients:'princípio ativo',
  verified_reference_pack:'caixa de referência', verified_equivalence:'equivalência da apresentação',
};

export function describeBasketGenerics(items, retailerNames) {
  const lines = [];
  for (const item of items ?? []) {
    const groups = new Map();
    for (const row of item.retailers) {
      const fields = (row.missingFields ?? []).map(field => fieldNames[field]).filter(Boolean);
      const reason = descriptions[row.status] + (fields.length ? ' (' + fields.join(', ') + ')' : '');
      const detail = [reason, ...(row.names ?? [])].join(' · ');
      if (!groups.has(detail)) groups.set(detail, []);
      groups.get(detail).push(retailerNames[row.retailer]);
    }
    const observations = [...groups].map(([detail, chains]) => chains.join(', ') + ' — ' + detail);
    lines.push('Genéricos para ' + item.query + ': ' + observations.join('. ') + '.');
  }
  return lines.join('\n');
}
