import {describePickupEstimate} from 'paguemenos-cli/fulfillment-timing';
import {currency, retailerNames, itineraryText} from './basket-display.js';
import {describePickupStop} from 'paguemenos-cli/pickup-plans';
import {localCoverage, publishedAddress} from './stock-coverage.js';
import {packSizeReply} from './pack-size-reply.js';
import {describeBasketGenerics} from './basket-generics.js';
import {clarifyLookup} from './name-choices.js';
import {observationSources, releaseCheckMarker} from './monitoring.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { createRequire } from 'node:module';
const { version } = createRequire(import.meta.url)('../package.json');
import {purchaseCatalogNotice} from 'drogasil-cli/retailer-workflows';
import { registerDrogasilTools } from 'drogasil-cli/mcp-tools';
import {purchaseDescription, purchaseSchema} from './named-baskets.js';
import { providers, retailPartners } from './providers.js';
import {hostedTools} from './hosted-retailers.js';
import { operations, request, schemas } from './index.js';
import {compactPurchaseReply} from './purchase-reply.js';
import {applyDistances, setDistanceAlertSink} from './distance/index.js';
import {describeDistance, distanceBasis, distanceNotes} from './distance/text.js';

const shoppingLocation = 'Use only the location the shopper supplied for this conversation, explicitly shared through the client, or specifically designated as a standing shopping location. A CEP seen in a previous chat, test or example gives no permission to mention or send it. When local availability needs an origin, ask once for a CEP or coordinates. A newly supplied location takes precedence.';
const productNames = 'Accept a supplied SKU silently. Never ask for, mention, or display a SKU, its value, or a barcode in any user-facing reply, including errors and follow-ups. Identify products by name and presentation. Start the answer with the product name, even if the shopper supplied a number. When explaining a match across catalogs, cite the listings and say which brand, strength, form and pack they document. Use the name and presentation for follow-up choices.';

const pickupGuidance = 'Em uma busca restrita à rede, indique as retiradas verificadas para essa bandeira. Para a filial mais próxima, diga “a mais próxima que o localizador mostra” quando a cobertura integral for desconhecida. Quando a pessoa perguntar se pode ir buscar, diga o que aquela loja informou. A consulta mostra opções de retirada ou unidades na filial. Se a oferta tiver fulfillmentReason=no_method_for_origin, diga que o site não ofereceu entrega nem retirada dessa opção para o local informado. A quantidade física exige um saldo publicado pela filial. Uma reserva depende de confirmação expressa da loja. Para um pedido online, oriente a aguardar o aviso de que está pronto antes de sair. Se houver um prazo estimado, apresente-o como estimativa. Horário de funcionamento, telefonema e envio de um pedido por si sós não garantem que a caixa esteja separada.';

const presentationGuidance = 'O catálogo encontrou várias apresentações. Em uma pergunta de balcão, faça uma pergunta curta sobre uma diferença que aparece nas opções e que a pessoa ainda não especificou. Priorize dose, forma ou liberação quando diferirem. Se só o tamanho da caixa importar, pergunte quantos comprimidos ela procura. Guarde a relação de produtos para quando a pessoa pedir as opções. Uma apresentação ainda por escolher não confirma estoque. Se já houver resultados de outros itens da cesta, apresente-os. Quando a pessoa escolher uma embalagem, acrescente esse tamanho à consulta do mesmo item. Fabricantes alternativos continuam em uma única linha do pedido.';

const priceGuidance = 'Para “qual sai mais em conta?”, comece pela opção disponível de menor preço conhecido para a quantidade pedida. Em cada tabela da Drogasil, lowestPricedStockedOption aponta para essa linha. Nas outras redes, lowestPricedPickup identifica a oferta de retirada. Se houver uma opção mais perto, mencione-a depois. Se houver preço, consulta ou estoque pendente, limite a comparação às ofertas confirmadas. Use a cobertura da consulta inteira ao responder.';

function needsPresentationChoice(table) {
  if (table.status === 'choose_reference') return table.choices?.length > 1;
  return ['ambiguous', 'presentation_options'].includes(table.status) && table.candidates?.length > 1;
}

function shopperProductName(table) {
  return [table.query, table.requestedBrand?.name].find(value => value && !/^\d+$/.test(value));
}

// Keep a pending pack choice attached to its own retailer and original basket line.
function pendingRouteChoices(basket, outcomes, args) {
  const partial = basket.partialBasket;
  if (!partial) return [];
  const choices = [];
  const pending = new Map();
  const unfilled = [...(partial.unfilled ?? []), ...partial.plans.flatMap(plan => plan.unfilled ?? [])];
  for (const {item,outcomes:reasons} of unfilled) {
    for (const {retailerId,reason} of reasons) {
      if (reason === 'presentation_choice') pending.set(retailerId + ':' + item,{retailerId,item});
    }
  }
  for (const {retailerId,item} of pending.values()) {
    const group = outcomes.find(row => (row.retailerId ?? args.retailer) === retailerId);
    const table = group?.tables?.[item];
    if (!table || table.referenceCatalog || !needsPresentationChoice(table)) continue;
    const products = (table.choices ?? table.candidates ?? []).filter(p => p.name).map(p => ({
      name:p.name, sku:p.sku, ...(p.sellerId && {sellerId:p.sellerId}),
    }));
    if (products.length > 1) choices.push({retailerId,item,products});
  }
  return choices;
}

function referenceChoiceTables(result) {
  return (result.tables ?? [result]).filter(table => ['choose_reference','ambiguous'].includes(table.status) &&
    table.referenceCatalog === 'drogasil' && table.presentationChoices?.length);
}

function referencePresentationQuestion(tables) {
  const byItem = new Map();
  for (const table of tables) {
    const item = table.query ?? table.presentationChoices[0];
    if (!byItem.has(item)) byItem.set(item, new Set());
    for (const title of table.presentationChoices) byItem.get(item).add(title);
  }
  const options = new Intl.ListFormat('pt-BR', {type:'disjunction'});
  const groups = [...byItem.values()];
  const source = 'No catálogo de referência da Drogasil, encontrei ';
  if (groups.length > 1) {
    return source + 'estas opções.\n' + groups.map(titles => '• ' + options.format(titles)).join('\n') +
      '\nQual apresentação devo procurar para cada item?';
  }
  return source + options.format(groups[0]) + '. ' + (groups[0].size === 1
    ? 'É essa a apresentação que você procura?' : 'Qual dessas apresentações você procura?');
}

function unverifiedEquivalents(result) {
  return (result.tables ?? [result]).filter(table => table.status === 'no_match' &&
    table.requestedBrand?.status === 'no_exact_catalog_match');
}

const prescriptionScope = 'For a question about a particular medicine, give the prescription and retention facts for that pack, cite their sources and stop there. General claims about which drug classes require retention need their own applicable official source and a question about those classes.';

const descriptions = {
  retailers: 'List supported Brazilian retailers and the stock and price evidence each can provide.',
  search: 'Find individual product listings in the selected catalogs. For “quais apresentações você encontra?”, available forms, strengths or prescription questions, start with pharmacy_info, even for a misspelling. For nameChoice ask its question, wait for the selected name and pass that option’s onSelect. For a medication name confirmation, ask only confirmation.question verbatim. Stop for the reply. Sim accepts that single term: call pharmacy_search with onYes. Não: call pharmacy_suggest with onNo and show the remaining terms. Use activeIngredients and ingredientEvidence for ingredient questions. Return listings from the requested pharmacies. For presentationConflicts, show what each pharmacy lists and explain that the listings do not establish whether the packs are the same. A page of search results alone cannot establish exclusivity.',
  suggest: 'Suggest search terms for the selected pharmacy or pharmacies. Always supply the requested retailer. Return suggestions without products or CEP. If nameChoice is present ask its question and wait for a specific choice, then use its onSelect. For a single suggestion ask confirmation.question and wait. Sim: call pharmacy_search with onYes. Não: call this tool with onNo, list the remaining terms, and wait for a selection. When alternatives include onSelect, resume their indicated tool. If none remain, ask for another spelling. Use listAll only on an explicit request for all suggestions.',
  compare: 'Compare a named presentation and its verified generics at one, several, or all three pharmacies in one call. Send retailer for one chain or retailers for a selection. Omit both for all three. With a numeric local product ID across chains, retailer identifies its owner. For prices alone omit location. For local availability pass the shared CEP or coordinates in this call. After settling brand/generic preference, show the requested product first, then verified generics. Report checkout pickup and delivery evidence. For “na minha loja mais próxima” pass store=nearest to identify the directory branch and check its pickup offer exclusively. closestQuotedPickup ranks the returned pickup options with known distances. For a fixed branch across chains, nearestAmongSelected identifies the closest verified branch, including equal distances. If unconfirmed, report that the closest could not be established. Use Drogasil reported quantities or dated partner inventory for physical stock. A pickup quote confirms the requested quantity for pickup. Use expandSearch only after the shopper accepts the offered 25 km search.',
  basket: 'Quote an explicitly identified basket at one partner using known retailer product and seller identifiers, quantities and the shared CEP or coordinates. Only commonPickupPoints apply to all lines. For a shopper requesting products by name, a retained selection or a pickup itinerary, call plan_purchase directly.',
  baskets: 'Compare an explicitly barcode-defined basket at exactly the selected retailers. For named shopping lists and route planning, call plan_purchase directly. Send the whole basket once. For presentation_unconfirmed, ask which named pack the person wants, then pass its retailer and sku in that item’s selectedPack in the next whole-basket call. Report complete product subtotals verified for the shared CEP or coordinates separately from Drogasil catalog estimates, and report missing items and fees.',
  stores: 'Look up branches, addresses, published opening hours and phone numbers for the selected retailer or retailers in one call. Page each directory independently. For a national directory, omit location. At Pague Menos, cite observedAt and describe the branches found in the published survey. Its coverage.complete is unknown. For stores near someone, use their shared origin for a live lookup. With a CEP, Drogasil returns branches in the postal neighborhood or city. Its distance order requires coordinates. Use displayName or storeName and the address to identify a branch. Use published schedules for the requested day and distinguish holiday opening from known hours. Only a shopping lookup can confirm availability.',
  info: 'For a question only about the pack size listed at one or more pharmacies (e.g. “de quantos mL é o frasco?”), send focus=pack and use the returned reply as the complete answer. For nationwide registrations and mixed factual questions omit focus. Answer questions like “quais apresentações você encontra?”, “tem em gotas?” when asking about forms, strengths, pack sizes or prescriptions. Start here with the name as typed, including misspellings. In presentationConflicts cite each listing separately. Identity and exclusivity remain unconfirmed, including in the opening answer. An absent barcode or warning does not establish a match. This factual lookup needs no CEP. Send all requested names and retailers together. Pass retailer for one catalog or retailers for an ordered selection. Present findings and missing or failed lookups by retailer. For a retailer-specific identifier select its owning catalog. Group the requested facts by form. Pair each strength with the exact form that documents it and preserve liquid units. Report only what the returned page establishes. Quote prices or stock only if the person asks for them. Cite presentationSource for a corroborated liquid denominator. Use routeEvidence for the verified route of the exact pack and cite its URL. For conflicting_evidence say “via não confirmada”, including in conclusions about which packs exist. Answer the facts requested. When asked about prescriptions, read required, retained and form separately. Cite prescriptionEvidence or the pack and prescription.stripeRule for a published stripe. A stripe alone does not establish retention. For a card with packConflict, state the bottle volumes printed in its title and quantity field and cite source. The volume remains unconfirmed. If unconfirmedProducts contains manufacturerClaims, identify each disputed pack separately and say which sources disagree about its manufacturer. The item title and page title can differ on the same retailer page. Answer independently verified facts for that pack. A national-source outage still permits reporting verified local facts. Exact controlled forms require prescription.form and its official prescription.rule link. Missing labels are unconfirmed. Pages refer to catalog search. ' + prescriptionScope,
  snapshot: 'Save catalog observations for the requested pharmacies. Supply retailer for one run, or retailers for separate runs in selection order. maxItems applies per pharmacy. Read each run with pharmacy_read_snapshot. Catalog availability describes online offers.',
  read_snapshot: 'Read a page of a saved catalog snapshot. When the user asks for particular details, select the corresponding fields, for example name and currentPrice. Check state and nextOffset before claiming the run is complete.',
  product: 'Read catalog facts and online prices for one SKU, an ordered batch of SKUs, or one exact barcode. Always supply the owning retailer. For a price comparison across retailers, pharmacy_prices identifies the product at the original pharmacy and quotes the requested retailers in one call. Do not infer a prescription rule from a missing fact.',
  stock: 'Check one retailer and SKU at the supplied location. All three accept CEP or coordinates. Drogasil reports branch stock. At partner chains, offers describe checkout. When branchInventory supplies a dated count, report its branch and observation time. Missing or stale stock is unknown. Use includeAll for observed zeros and expandSearch only after consent.',
  prices: 'Compare advertised prices for the same pack across pharmacies. When someone names the pharmacy where they saw a product, put it in retailer and put the pharmacies to compare in retailers in one call. For online prices, use the medication name and omit location. Rank onlineOffers by selling price. Say these prices were observed online without a selected location. A saved CEP can change the displayed offer. If catalogs describe different packs and candidates are returned, ask which named presentation the person wants. Reuse their choice and its original pharmacy for the price comparison. For conflicting_bottle_volume, report the volumes in the product title and quantity field and leave that listing out of the ranking. List price is the comparison price from the same seller. Use the published discount percentage when supplied. For local quotes, reuse the shared CEP or coordinates and rank verifiedOffers separately. Use retailers for the target chains. For a named product at one chain you can send retailer. If a shopper supplies a local identifier, retailer identifies its owner. For requires_retailer ask the returned question and wait. Once the shopper names the owner, call this tool once with the original query, retailer set to the owner and retailers still set to the originally requested chains. This call identifies the pack. Report prices only from the selected offers. For choose_reference, ask which pack the shopper wants. Ask about generic consent for brand shopping.',
};

function confirmFirst(group, original) {
  const [term] = group.suggestions ?? [];
  if (!term || group.confirmation || group.nameChoice) return group;
  const scope = group.retailers ? {retailers:group.retailers} : {retailer:group.retailerId};
  return { ...group, suggestions: [term], confirmation: {
    question: `Você quis dizer ${term}?`,
    onYesTool: 'pharmacy_search', onNoTool: 'pharmacy_suggest',
    onYes: { query: term, ...scope },
    onNo: { query: original, ...scope, declinedTerm: term },
  } };
}

export function catalogReply(name, args, data) {
  if (data.nameChoice || data.confirmation) return data;
  if (name === 'search') return { ...data, results: data.results.map(group => confirmFirst(group, args.query)) };
  if (name === 'suggest' && !args.declinedTerm && !args.listAll) return confirmFirst(data, args.query);
  return data;
}
function medicationSourceNotes(data) {
  const content = [];
  const groups = data.retailerId ? [data] : data.results ?? [];
  const disputedQueries = new Set();
  for (const group of groups) {
    for (const row of group.results ?? []) {
      if ([...row.products ?? [], ...row.unconfirmedProducts ?? []].some(card => card.packConflict))
        disputedQueries.add(row.query);
    }
  }
  const sources = new Set();
  const bottles = new Set();
  for (const group of groups) {
    for (const entry of group.results ?? []) {
      const retailer = retailerNames[group.retailerId];
      if (disputedQueries.has(entry.query)) {
        for (const card of [...entry.products ?? [], ...entry.unconfirmedProducts ?? []]) {
          if (card.packConflict) {
            const notice = purchaseCatalogNotice({presentationIssues:[{status:'conflicting_bottle_volume', name:card.name, ...card.packConflict}]});
            bottles.add([retailer + ' — ' + notice, card.source].filter(Boolean).join('\n'));
          }
        }
        for (const card of entry.products ?? []) {
          if (card.packConflict) continue;
          const packs = card.packs ?? [card.pack].filter(Boolean);
          if (packs.length) bottles.add([retailer + ' — ' + card.name + ' · Embalagem publicada: ' + packs.join(', '), card.source].filter(Boolean).join('\n'));
        }
        continue;
      }
      for (const card of entry.products ?? []) {
        if (!card.name || !card.source || !card.presentationSource) continue;
        sources.add(card.name + ' — [ficha da ' + retailer + '](' + card.source +
          ') e [apresentação no catálogo da Drogasil](' + card.presentationSource + ')');
      }
    }
  }
  if (bottles.size) content.push({type:'text',text:[...bottles,
    'Ao responder sobre o tamanho, cite a ficha de cada rede solicitada e encerre com o volume confirmado ou incerto naquela rede. A causa da divergência e a embalagem entregue pela rede com a divergência são desconhecidas.'].join('\n')});
  if (sources.size) content.push({type:'text',text:'Fontes para a apresentação consultada:\n' +
    [...sources].join('\n')});
  return content;
}

// Some clients render structuredContent and some read only the text blocks.
export function toolReply(name, args, value) {
  let data = catalogReply(name, args, Array.isArray(value) ? { retailers: value } : value);
  if (['plan_purchase', 'stock', 'prices', 'basket', 'baskets'].includes(name) ||
      (name === 'compare' && (args.zipcode || args.coordinates))) {
    data = { ...data, orderEvidence: { orderPlacedByTool: false, reservation: 'unconfirmed', readyForPickup: 'unconfirmed' } };
  }
  if (args.store && !data.nameChoice && !data.confirmation && (data.fixedStore || data.results?.some(r => r.fixedStore))) {
    data = {...data, storeScope:'fixed_branch', nextAction:'answer_for_selected_branch'};
  }
  const prompt = data.confirmation ?? (data.results?.length === 1 && data.results[0].confirmation);
  if (name === 'info' && args.focus === 'pack' && !prompt && !data.nameChoice && data.results) {
    return packSizeReply(data, args.queries);
  }
  const content = [];
  let structuredContent = data;
  const packChoices = name === 'prices' ? [data] : name === 'baskets' ?
    (data.results ?? []).flatMap(group => group.pending ?? []) : [];
  const questions = new Set();
  for (const choice of packChoices) {
    if (choice.status === 'selected_pack_unavailable') questions.add('A caixa escolhida saiu das ofertas consultadas. Quer escolher outra apresentação?');
    if (choice.status !== 'presentation_unconfirmed' || !choice.question) continue;
    const labels = [...new Set((choice.candidates ?? []).map(row =>
      [row.name ?? row.itemName, row.activeIngredients?.join(', ')].filter(Boolean).join(' · ')))];
    questions.add([choice.question, ...labels].join('\n'));
  }
  if (questions.size) {
    const reply = [...questions].join('\n\n');
    structuredContent = {...data, interaction:'awaiting_pack_choice', reply};
    content.push({type:'text',text:reply});
  } else if (data.status === 'requires_retailer' && data.question) {
    content.push({type:'text', text:data.question});
  } else if (data.nameChoice) {
    const nextTool = data.nameChoice.tool ?? (name === 'plan_purchase' ? 'plan_purchase' : 'pharmacy_search');
    structuredContent = {...data, interaction:'awaiting_name_choice', reply:data.nameChoice.question, nextTool};
    content.push({type:'text',text:data.nameChoice.question + '\nAguarde a escolha de um nome. Use ' + nextTool +
      ' com onSelect da opção escolhida. Se a pessoa disser apenas “sim”, peça que escolha um dos nomes.'});
  } else if (name === 'suggest' && args.declinedTerm) {
    const terms = data.suggestions;
    const qualifier = data.status === 'source_failed' ? 'A consulta de outros nomes falhou. ' :
      data.status === 'partial' ? 'Parte das redes não respondeu. ' : '';
    const reply = qualifier + (terms.length ? 'Encontrei '+terms.join(', ')+'. Qual desses nomes aparece na caixa?' :
      'Pode me dizer outra parte do nome ou como ele aparece na caixa?');
    structuredContent = {...data, interaction:terms.length ? 'awaiting_alternative_name' : 'awaiting_spelling', reply};
    let afterChoice = data.alternatives?.length && args.resumePurchase
      ? ' Após a pessoa escolher um nome, chame plan_purchase uma vez com onSelect da alternativa escolhida para consultar a cesta inteira.' : '';
    if (args.resumeInfo && terms.length) {
      const {tool, queries, index, ...options} = args.resumeInfo;
      const selection = args.retailers ? {retailers:args.retailers} : {retailer:args.retailer};
      structuredContent.alternatives = terms.map(term => ({term, tool, onSelect:{
        ...(tool === 'pharmacy_info' && selection), ...options,
        queries:queries.map((original, i) => i === index ? term : original),
      }}));
      afterChoice = ' Após a escolha de um nome, use ' + tool + ' com onSelect da alternativa correspondente.';
    }
    content.push({type:'text', text:reply+'\nResponda com o texto acima e aguarde.' + afterChoice});
  } else if (prompt) {
    const instructions = [
      'Responda agora com esta pergunta exata e aguarde:',
      prompt.question,
      'Se a pessoa responder “sim”, execute ' + prompt.onYesTool + ' com ' + JSON.stringify(prompt.onYes) + '.',
      'Se responder “não”, busque as outras sugestões com ' + prompt.onNoTool + ' e os argumentos ' +
        JSON.stringify(prompt.onNo) + '. Apresente os termos retornados.',
    ].join('\n');
    structuredContent = { interaction: 'awaiting_confirmation', reply: prompt.question, nextTurn: instructions, ...data };
    content.push({type:'text', text:instructions});
  }
  if ((name === 'search' || name === 'info') && data.presentationConflicts?.length) {
    const conclusion = 'As fichas das redes consultadas deixam em aberto se as apresentações abaixo são a mesma caixa ou se alguma é exclusiva de uma rede.';
    const text = ['Confira os nomes, as apresentações e os princípios ativos descritos por cada rede. A equivalência entre elas está a confirmar.'];
    if (name === 'info') {
      structuredContent = {presentationConclusion:conclusion, presentationConflicts:data.presentationConflicts, ...structuredContent};
      text.unshift(conclusion);
    }
    for (const conflict of data.presentationConflicts) {
      const lines = conflict.listings.map(row => {
        const facts = row.publishedFacts;
        const label = retailerNames[row.retailerId] + ' — ' + row.name;
        return [label, row.activeIngredients?.join(', '), facts?.strengths.join(', '), facts?.forms.join(', '), facts?.release.join(', '),
          facts?.routes.join(', '), row.productUrl].filter(Boolean).join(' · ');
      });
      if (conflict.query) lines.unshift(conflict.query);
      text.push(lines.join('\n'));
    }
    text.push(name === 'info'
      ? 'Para perguntas sobre equivalência ou exclusividade, abra a resposta com presentationConclusion e cite o que cada ficha diz. Uma bula descreve a apresentação do fabricante. Para atribuí-la à oferta divergente, é preciso confirmar a embalagem naquela rede. A causa da divergência é desconhecida. Encerre com o que as fontes permitem concluir.'
      : 'Apresente as diferenças publicadas. Para estas fichas, deixe em aberto se é a mesma caixa ou se alguma rede tem exclusividade.');
    content.push({type:'text', text:text.join('\n\n')});
  }
  if (name === 'prices' && data.status === 'matched') {
    const heading = data.reference?.name ?? data.reference?.itemName;
    const lines = heading ? [heading] : [];
    for (const [offers, label] of [[data.verifiedOffers,'Preço para a localização informada'], [data.onlineOffers,'Preço anunciado online']]) {
      for (const offer of offers ?? []) {
        const price = Number.isFinite(offer.currentPrice) ? currency.format(offer.currentPrice) : 'a confirmar';
        const product = offer.productUrl ? '[' + offer.retailer + '](' + offer.productUrl + ')' : offer.retailer;
        lines.push(label + ' · ' + product + ' · ' + price);
      }
    }
    if (lines.length) content.push({type:'text',text:lines.join('\n') +
      '\nResponda com o nome da apresentação e os preços das redes pedidas. A ficha de referência identifica a embalagem. Use checkedRetailers para explicar consultas pendentes.'});
  }
  if (name === 'info') content.push(...medicationSourceNotes(data));
  const distanceText = distanceNotes(data.distanceInfo);
  if (distanceText) content.unshift({type:'text', text:distanceText});
  content.push({type:'text', text:JSON.stringify(structuredContent)});
  return {content, structuredContent};
}



const addressGuidance = 'Ao identificar uma filial, transcreva o endereço publicado. Preserve abreviações de bairro e omita componentes ausentes.';

function localRangeGuidance(results, canExpand) {
  const lines = [];
  for (const result of results) {
    const coverage = localCoverage(result);
    const name = retailerNames[result.retailerId];
    const incomplete = result.stockIncomplete || result.purchase?.stockIncomplete;
    if (coverage?.allZero && coverage.stockUnknown === false && !incomplete && coverage.checkedStores > 0) {
      const count = coverage.checkedStores;
      const reach = Number.isFinite(coverage.radiusKm)
        ? ', com a mais distante a ' + coverage.radiusKm.toLocaleString('pt-BR') + ' km em linha reta' : '';
      lines.push('A ' + name + ' informou saldo físico zero em ' + count + (count === 1 ? ' filial' : ' filiais') + reach + '.');
    } else if (!coverage || coverage.stockUnknown || incomplete) {
      lines.push('A cobertura do estoque físico da ' + name + ' ficou sem confirmação.');
    }
  }
  lines.push(canExpand ? 'Pergunte se a pessoa quer ampliar a busca para 25 km e aguarde a resposta.' :
    'Informe as opções de retirada confirmadas e encerre a busca local.');
  return lines.join(' ');
}

function expandedGuidance(wider) {
  const lines = ['Busca ampliada até ' + wider.radiusKm + ' km em linha reta.'];
  if (Number.isSafeInteger(wider.checkedStores)) lines.push('Filiais consultadas nesse alcance: ' + wider.checkedStores + '.');
  const stores = wider.stores;
  if (!wider.partial && Number.isSafeInteger(wider.totalStockedStores)) {
    const n = wider.totalStockedStores;
    lines.push(n + (n === 1 ? ' filial atendeu' : ' filiais atenderam') + ' à quantidade pedida de pelo menos uma opção.');
    if (n > stores.length) lines.push('Listando as ' + stores.length + ' mais próximas.');
  } else {
    lines.push('O total de filiais com a quantidade pedida ficou sem confirmação. Mostre apenas as disponibilidades confirmadas.');
  }
  lines.push(addressGuidance);
  for (const store of stores) {
    const address = store.publishedAddress ?? publishedAddress(store.address);
    const label = [retailerNames[store.retailerId],store.name,address].filter(Boolean).join(' — ');
    lines.push(label);
  }
  lines.push('Informe os itens e as quantidades das filiais listadas. Uma filial omitida pode ter quantidade inferior à pedida. Recomende ligar antes de sair.');
  return lines.join('\n');
}


function singlePickupReply(result) {
  if (result.planningScope !== 'one_pack_alternatives' || result.products?.length !== 1 ||
      result.purchase || result.fixedStore || result.quoteStatus === 'partial') return null;
  const [product] = result.products;
  const point = product.closestQuotedPickup;
  if (product.localStatus !== 'available' || point?.channel !== 'pickup-in-point' || !point.pickupPointId ||
      !Number.isFinite(point.distanceKm) || !Number.isSafeInteger(product.requestedQuantity) ||
      product.requestedQuantity < 1 || product.branchQuantity != null) return null;
  const address = describePickupStop({name:point.branch, address:point.address});
  if (!address) return null;
  const label = [product.name, product.manufacturer, product.type].filter(Boolean).join(' · ');
  const quantity = product.requestedQuantity === 1 ? 'uma caixa' : product.requestedQuantity+' caixas';
  const price = Number.isFinite(product.currentPrice) ? ', a '+currency.format(product.currentPrice)+' por caixa' : '';
  const km = describeDistance(point.distance) ?? point.distanceKm.toLocaleString('pt-BR',{maximumFractionDigits:2}) + ' km em linha reta';
  const estimate = describePickupEstimate(point);
  return 'Segundo o site, dá para retirar '+quantity+' de '+label+price+', na '+address+
    ' ('+km+'), a filial mais próxima entre as que ofereceram retirada.' +
    (estimate ? ' Previsão de retirada: '+estimate+'.' : '');
}

export function shoppingReply(response, args = {}) {
  const data = response.structuredContent;
  if (!data) return response;
  const guidance = {};
  if (data.optionTables?.some(t => t.rows.length > 1) ||
      (data.optionTables?.length > 1 && data.optionTables.some(t => t.rows.length))) {
    guidance.optionGuidance = 'Para cada medicamento, use os códigos de optionTables exatamente como vieram. Mostre rede, filial, distância, tipo, preço e a quantidade física quando informada. Uma cotação de retirada confirma apenas as embalagens pedidas. Onde closestConfirmed for false, a filial mais próxima ficou sem confirmação.';
  }
  const wider = data.expandedSearch ?? data.purchase?.expandedSearch;
  if (wider) guidance.expandedGuidance = expandedGuidance(wider);
  const outcomes = data.results ?? [data];
  let basket = data.crossRetailerPlans ?? data.pickupPlans ?? (outcomes.length === 1 ? outcomes[0].pickupPlans : undefined);
  const routesOnly = args.focus === 'plans' && args.items?.length > 1 && !args.store && !args.expandSearch;
  const solo = outcomes.length === 1 ? outcomes[0] : undefined;
  const native = routesOnly && !basket && solo?.status === 'complete' && solo.plans?.length &&
    (solo.retailerId ?? args.retailer) === 'drogasil' ? solo : undefined;
  if (native) basket = {...native, comparison:native.tradeoff, searchLimited:native.searchComplete === false};
  const completePlan = basket?.status === 'complete' && basket.plans?.length > 0;
  const referenceChoices = outcomes.flatMap(row => referenceChoiceTables(row).map(table =>
    [retailerNames[row.retailerId], shopperProductName(table), table.presentationChoices.join(' / ')].filter(Boolean).join(' · ')));
  const awaitingPack = referenceChoices.length > 0;
  if (awaitingPack && !completePlan) {
    guidance.referencePresentationQuestion = referencePresentationQuestion(outcomes.flatMap(referenceChoiceTables));
  }
  if (!wider && data.storeScope !== 'fixed_branch' && outcomes.some(row => !row.fixedStore && row.planningScope === 'one_pack_alternatives')) {
    guidance.pickupDisplayGuidance = 'Para uma pergunta comum de compra, mostre cada apresentação uma vez, somente na filial mais próxima com retirada oferecida para a quantidade pedida. Se a distância estiver incompleta, diga que a filial mais próxima ficou sem confirmação. Liste outras filiais ou entrega quando a pessoa pedir. Uma opção cabe em uma frase.';
    const reply = singlePickupReply(data);
    if (reply) guidance.suggestedPickupReply = reply;
  }
  const conflicts = outcomes.flatMap(row => (row.tables ?? [row]).filter(table => table.presentationIssues?.length)
    .map(table => [retailerNames[row.retailerId], purchaseCatalogNotice(table)].filter(Boolean).join(' — ')));
  if (conflicts.length) guidance.packConflictGuidance = conflicts.join(' ');
  const misses = outcomes.flatMap(row => row.catalogMisses ?? []);
  const onlyCatalogMisses = outcomes.length > 0 && outcomes.every(row =>
    row.catalogMisses?.length > 0 && row.catalogMisses.length === row.tables?.length);
  let catalogMissSummary;
  if (misses.length) {
    const names = new Map();
    for (const miss of misses) {
      if (!names.has(miss.item)) names.set(miss.item, {name:miss.name, retailers:[]});
      const qualifier = miss.reason === 'requested_brand_not_found' ? ' (marca ou fabricante solicitado)' : '';
      names.get(miss.item).retailers.push(retailerNames[miss.retailerId] + qualifier);
    }
    const details = [...names.values()].map(({name,retailers}) =>
      name + ' — sem correspondência confirmada nos resultados de ' + retailers.join(', ') + '.');
    catalogMissSummary = details.join(' ') + ' O estoque dessas apresentações ficou sem confirmação.';
    guidance.catalogMissGuidance = catalogMissSummary + ' Limite a resposta às embalagens pedidas. Aguarde um pedido da pessoa para pesquisar ou cotar uma alternativa.';
  } else if (outcomes.some(row => row.tables?.some(t => t.status === 'no_match'))) {
    catalogMissSummary = 'Não encontrei essa apresentação no catálogo consultado. O estoque dessa apresentação ficou sem confirmação.';
    guidance.catalogMissGuidance = catalogMissSummary;
  }
  if (outcomes.some(row => row.tables?.some(t => t.status === 'requested_brand_not_found'))) {
    guidance.manufacturerGuidance = 'Diga “Não encontrei essa apresentação do fabricante no catálogo consultado”. Preserve a preferência nesse item. Use a URL apenas como link da fonte.';
  }
  const otherPackChoices = outcomes.some(row => row.tables?.some(needsPresentationChoice));
  if (!completePlan && (awaitingPack || otherPackChoices)) guidance.presentationGuidance = presentationGuidance;
  if (completePlan && otherPackChoices) {
    guidance.otherRetailerChoices = 'O plano confirmado atende a cesta inteira. Na rede com várias apresentações, deixe a escolha em aberto. Apresente o plano agora e aguarde a pessoa escolher se quiser comparar outra caixa.';
  }
  if (awaitingPack) guidance.referencePresentationGuidance = 'Apresentações documentadas no catálogo de referência da Drogasil: ' +
    referenceChoices.join('. ') + '. Nesta etapa, a disponibilidade dessas apresentações na rede indicada está em aberto. ' +
    (completePlan ? 'Mostre primeiro o plano completo confirmado. Ofereça esclarecer a apresentação na outra rede se a pessoa quiser compará-la.' :
      'Após a escolha, consulte o nome com a apresentação escolhida na mesma rede, preservando os demais itens, preferências, quantidades, filial e origem.');
  const compared = outcomes.flatMap(row => (row.tables ?? [row]).filter(t => t.comparisonOptions?.length)
    .map(t => [retailerNames[row.retailerId],t.requestedBrand?.name,
      t.requestedBrand?.status==='listed' ? 'marca encontrada' : 'caixa da marca não encontrada'].filter(Boolean).join(' · ')));
  if (compared.length) guidance.registeredComparisonGuidance = compared.join('. ') +
    ' — mostre primeiro a marca encontrada e sua disponibilidade. Mostre os genéricos em comparisonOptions pelo próprio nome, com preço e retirada confirmados para cada oferta. A quantidade solicitada para retirada não informa o estoque físico. ' +
    'Segundo a Anvisa, um similar prescrito não pode ser trocado diretamente por um genérico. Cite registeredPresentation.guidanceUrl. Essas ofertas servem para comparação e ficam fora do plano da marca.';
  const unverified = outcomes.flatMap(row => unverifiedEquivalents(row).map(table =>
    [retailerNames[row.retailerId], shopperProductName(table)].filter(Boolean).join(' · ')));
  if (unverified.length) guidance.equivalenceGuidance = unverified.join('. ') +
    ' — a busca não encontrou a caixa da marca nessa rede nem confirmou um genérico com a mesma apresentação. O estoque ficou sem confirmação.';
  if (data.storeScope !== 'fixed_branch' && outcomes.some(row =>
    row.lowestPricedPickup || row.tables?.some(table => table.lowestPricedStockedOption) ||
    row.purchase?.tables?.some(table => table.lowestPricedStockedOption))) guidance.priceGuidance = priceGuidance;
  if (!awaitingPack && outcomes.some(row => row.fixedStore)) {
    guidance.fixedStoreGuidance = 'A consulta à filial escolhida terminou. Responda agora sobre essa filial e encerre o turno. Verifique outra loja apenas se a pessoa solicitar essa busca. Não faça outra chamada para procurar uma alternativa por iniciativa própria. Use o nome e endereço em fixedStore.branch. Para offered, diga “Segundo o site, dá para retirar a quantidade pedida nessa loja”. Para not_offered, diga que o site não ofereceu retirada nessa loja. Para unconfirmed ou lookup_failed, informe que a retirada ficou sem confirmação. Se faltarem distâncias, limite a afirmação de proximidade às lojas com distância conhecida.';
  }
  if (!awaitingPack && !wider && data.coverage && outcomes.every(row => retailerNames[row.retailerId]) &&
      outcomes.some(row => localCoverage(row)?.allZero) &&
      !outcomes.some(row => row.fixedStore || row.fixedBranchId)) {
    guidance.retailerGuidance = localRangeGuidance(outcomes, data.coverage.canExpand);
  } else if (!awaitingPack && !wider && data.checkedRetailers && data.scope === 'whole_basket_per_retailer') {
    guidance.retailerGuidance = data.coverage?.canExpand
      ? 'A consulta local confirmou zero em todas as redes selecionadas. Informe a cobertura e pergunte se a pessoa quer ampliar para 25 km. Aguarde a resposta.'
      : 'Responda com os resultados locais das redes selecionadas e encerre a busca. Informe a disponibilidade confirmada e qualquer informação pendente.';
  }
  const itinerary = itineraryText(basket, native ? 'drogasil' : undefined);
  if (itinerary && !data.nextAction) {
    guidance.nextAction = basket.partialBasket ? 'answer_with_partial_basket' : 'answer_with_plan';
    guidance.itineraryGuidance = 'Informe a filial, o endereço e a distância de cada parada até a origem, os itens e o subtotal estimado. Quando houver uma comparação calculada, explique a economia e a mudança de paradas. Em uma cesta parcial, indique o que ficou pendente por rede. Apresente somente os roteiros verificados nesta resposta. Cada parada precisa da confirmação conjunta dos itens atribuídos a ela. As tabelas de opções servem para escolher produtos individualmente. Preserve os avisos de cobertura parcial.';
  }
  if (onlyCatalogMisses && !itinerary && !data.nextAction) guidance.nextAction = 'answer_with_catalog_miss';
  if (compared.length && !itinerary && !data.nextAction) guidance.nextAction = 'show_presentation_comparisons';
  if (awaitingPack && !completePlan) guidance.nextAction = 'clarify_presentation';
  if (routesOnly && itinerary && !compared.length && ['answer_with_plan','answer_with_partial_basket'].includes(guidance.nextAction)) {
    // A route-only reply carries the planner's joint quotes. Individual offer tables would imply unverified trips.
    const checked = data.checkedRetailers ?? [args.retailer];
    const chains = checked.map(id => retailerNames[id]).filter(Boolean);
    const incomplete = [...new Set(basket.lookupFailures?.map(failure => retailerNames[failure.retailerId]).filter(Boolean))];
    const pendingChoices = pendingRouteChoices(basket,outcomes,args);
    const questions = pendingChoices.map(({retailerId,products}) => retailerNames[retailerId] + ': ' +
      new Intl.ListFormat('pt-BR',{type:'disjunction'}).format([...new Set(products.map(p => p.name))]) +
      '. Qual apresentação você prefere?');
    const reply = [data.distanceInfo?.notice, chains.length && 'Redes consultadas: ' + chains.join(', ') + '.',
      itinerary, describeBasketGenerics(data.genericOutcomes, retailerNames),
      catalogMissSummary, guidance.packConflictGuidance, guidance.equivalenceGuidance,
      referenceChoices.length && 'Outras apresentações no catálogo de referência da Drogasil: ' + referenceChoices.join('. ') +
        '. A disponibilidade dessas alternativas nas redes indicadas ficou sem confirmação.',
      !pendingChoices.length && otherPackChoices && !referenceChoices.length && 'Há outras apresentações que ainda dependem da escolha da embalagem.',
      incomplete.length && 'Retirada com cobertura parcial: ' + incomplete.join(', ') + '.',
      native?.stockIncomplete && 'Parte do estoque das filiais ficou sem confirmação.',
      native?.priceIncomplete && 'Parte dos preços ficou sem confirmação.', ...questions].filter(Boolean).join('\n\n');
    const structuredContent = {focus:'plans', nextAction:guidance.nextAction, reply, orderEvidence:data.orderEvidence,
      ...(pendingChoices.length && {pendingChoices}), ...(data.distanceInfo && {distanceInfo:data.distanceInfo})};
    observationSources.set(structuredContent, data);
    return {content:[{type:'text',text:reply}], structuredContent};
  }
  const notes = [distanceNotes(data.distanceInfo), guidance.referencePresentationQuestion, describeBasketGenerics(data.genericOutcomes, retailerNames), itinerary,
    ...Object.entries(guidance).filter(([key]) => !['nextAction','referencePresentationQuestion'].includes(key)).map(([,text]) => text)].filter(Boolean);
  if (!notes.length) return response;
  const structuredContent = { ...data, ...guidance };
  return { ...response, structuredContent, content: [
    { type: 'text', text: notes.join(' ') },
    { type: 'text', text: JSON.stringify(structuredContent) },
  ] };
}

const purchaseReplyGuide = 'Within each retailer result, pickupPointIds refer to its pickupPoints, which hold the branch, address, distance and pickupHours, and deliveryOptionIds refer to its deliveryOptions. In pickupHours, dayOfWeek lists the days sharing those hours, as numbered by the retailer. In a table, allChoices applies to every choice. A pickupPlans entry with sameAs has the plans of crossRetailerPlans.';

const directoryToolTitles = {
  get_medication_info: 'Consultar informações de medicamentos na Drogasil',
  plan_purchase: 'Planejar a retirada de uma lista de compras',
  search_products: 'Pesquisar no catálogo da Drogasil',
  get_products: 'Consultar produtos por código na Drogasil',
  find_nearby_stock: 'Encontrar estoque em filiais da Drogasil',
  compare_products: 'Comparar apresentações na Drogasil',
  compare_pharmacy_prices: 'Comparar preços entre farmácias',
  collect_catalog_snapshot: 'Salvar uma consulta ao catálogo',
  read_catalog_snapshot: 'Ler uma consulta de catálogo salva',
  pharmacy_search: 'Pesquisar produtos nas redes selecionadas',
  pharmacy_product: 'Consultar um produto por SKU ou código de barras',
  pharmacy_suggest: 'Sugerir termos de busca nos catálogos',
  pharmacy_compare: 'Comparar apresentações de um produto',
  pharmacy_basket: 'Cotar a retirada de uma cesta em uma rede',
  pharmacy_baskets: 'Comparar a retirada de uma cesta entre redes',
  pharmacy_stores: 'Listar filiais das redes selecionadas',
  pharmacy_info: 'Consultar informações dos catálogos selecionados',
  pharmacy_snapshot: 'Salvar uma consulta das redes selecionadas',
  pharmacy_read_snapshot: 'Ler resultados salvos das redes selecionadas',
  pharmacy_prices: 'Consultar preços nas redes selecionadas',
};

export function createServer(monitor = null, hosted = null) {
  if (monitor?.distanceIssue) setDistanceAlertSink((kind, provider) => monitor.distanceIssue(kind, provider));
  const server = new McpServer({ name: 'farmacias-br', title: 'FarmaFaro', version }, {
    instructions: (hosted ? 'Use pharmacy_chain_lookup for Raia and São João. Discover supported chains with pharmacy_retailers and use pharmacy_stock for stock across the listed retailers. ' : '') + shoppingLocation + ' ' + purchaseDescription + ' ' + productNames + ' ' + pickupGuidance + ' ' + addressGuidance + ' Use pharmacy_* tools for Pague Menos and Drogaria São Paulo. For their factual questions call pharmacy_info without a CEP. For a brand shopping request settle generic preference first. A named shopping list or a returning shopper’s selection goes straight to plan_purchase. Use the returned itinerary to answer. For fixed-store shopping use plan_purchase with store=nearest for any chain. Drogasil reports shelf quantities and supports 25 km expansion. When a result has distanceInfo, describe each branch distance as its guidance says and start with its notice when present.'
  });
  const registry = {
    registerTool(name, options, handler) {
      const fields = options.inputSchema?.shape ?? options.inputSchema ?? {};
      const usesLocation = 'origin' in fields || 'zipcode' in fields || 'coordinates' in fields;
      const description = [options.description, productNames, ...(usesLocation ? [shoppingLocation] : [])].join(' ');
      const run = monitor ? (args, extra) =>
        monitor.run(name, args, () => handler(args, extra), extra?._meta?.[releaseCheckMarker] === true) : handler;
      const directoryTitle = hosted?.edition === 'directory' && directoryToolTitles[name];
      return server.registerTool(name, {...(directoryTitle && {title:directoryTitle}), ...options, description}, run);
    },
  };
  registerDrogasilTools({
    registerTool(name, options, handler) {
      if (name === 'plan_purchase') {
        // Distances now follow each branch's distance.basis, so the inherited
        // straight-line wording would contradict driving results.
        const description = options.description.replace('straight-line distances.',
          'the distance of each branch labelled as distanceInfo.guidance says.');
        return registry.registerTool(name, {...options, inputSchema:purchaseSchema,
          description:purchaseDescription + ' ' + purchaseReplyGuide + ' ' + description}, async args =>
          compactPurchaseReply(shoppingReply(toolReply(name, args, await request('plan', args)), args)));
      }
      if (name==='compare_pharmacy_prices') {
        return registry.registerTool(name,{...options,inputSchema:schemas.prices,
          description:descriptions.prices},async args=>toolReply('prices',args,await request('prices',args)));
      }
      if (['search_products','compare_products','get_medication_info'].includes(name)) {
        const description = 'Drogasil only. Ask the exact returned confirmation or nameChoice question before showing products. ' + options.description +
          (name === 'get_medication_info' ? ' ' + prescriptionScope : '');
        return registry.registerTool(name, {...options, description}, async (args, extra) => {
          const pending = await clarifyLookup(name, args, {retailer:'drogasil'});
          if (pending) return toolReply(name, args, {...pending, ...(name === 'search_products' && {products:[], page:args.page})});
          if (name !== 'search_products') {
            const response = await handler(args,extra);
            return response.structuredContent?.expandedSearch ? shoppingReply(response) : response;
          }
          const {products, pages} = await providers.drogasil.searchCatalogPage(args.query, args.page, args.limit);
          return toolReply(name, args, {
            status:products.length ? 'matches' : 'no_reference', page:args.page, pages,
            ...(!products.length && {hint:'Peça outra grafia ou apresentação se quiser ampliar a consulta.'}),
            products:products.map(({sku, name, brand, type, pack, currentPrice, activeIngredients, ingredientEvidence}) =>
              ({sku, name, brand, type, pack, referencePriceBRL:currentPrice, activeIngredients, ingredientEvidence})),
          });
        });
      }
      const shared = name==='read_catalog_snapshot';
      const description = shared ? options.description : 'Drogasil only. ' + options.description;
      if (name === 'find_nearby_stock') {
        return registry.registerTool(name,{...options,inputSchema:{...options.inputSchema,distanceBasis},description},async ({distanceBasis:basis,...args},extra) => {
          let response = await handler(args,extra);
          const located = await applyDistances(name,{origin:args.origin,distanceBasis:basis},response.structuredContent);
          if (located !== response.structuredContent) {
            const notes = distanceNotes(located.distanceInfo);
            response = {...response, structuredContent:located,
              content:[...(notes ? [{type:'text',text:notes}] : []), {type:'text',text:JSON.stringify(located)}]};
          }
          return response.structuredContent?.expandedSearch ? shoppingReply(response) : response;
        });
      }
      return registry.registerTool(name,{...options,description},handler);
    },
  }, z, retailPartners);
  if (hosted) hostedTools(registry,{...hosted,descriptions,toolReply});
  for (const [name, description] of Object.entries(descriptions)) {
    if (hosted && ['stock','retailers','search','product','suggest'].includes(name)) continue;
    registry.registerTool('pharmacy_' + name, { description, inputSchema: schemas[name],
      annotations: { readOnlyHint: name !== 'snapshot', destructiveHint: false, openWorldHint: !['retailers','read_snapshot'].includes(name) } }, async args => {
      const value = await request(name, args);
      const response = toolReply(name,args,value);
      const referenceEvidence = name === 'compare' && (value.results ?? [value]).some(row =>
        referenceChoiceTables(row).length || unverifiedEquivalents(row).length || (row.tables ?? [row]).some(t=>t.registeredPresentation || t.presentationIssues?.length));
      const localRange = name === 'compare' && (value.results ?? [value]).some(row => localCoverage(row)?.allZero);
      return referenceEvidence || localRange || value.expandedSearch || value.purchase?.expandedSearch ? shoppingReply(response) : response;
    });
  }
  return server;
}

export function mountMcp(app, serverForRequest, path='/mcp') {
  app.post(path, async (req, res) => {
    const server = serverForRequest(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.once('close', () => { void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  app.all(path, (_req, res) => res.set('Allow', 'POST').sendStatus(405));
}

export function localApp(monitor = null) {
  const app = createMcpExpressApp({ host: '127.0.0.1' });
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.get('origin') && req.get('origin') !== 'http://' + req.get('host')) return res.sendStatus(403);
    next();
  });
  app.get('/api/v1/retailers', (_req, res) => res.json(operations.retailers()));
  app.post('/api/v1/:operation', async (req, res) => {
    const { operation } = req.params;
    if (!Object.hasOwn(operations, operation)) return res.sendStatus(404);
    const input = schemas[operation].safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'invalid_request', fields: input.error.issues.map(issue => issue.path.join('.')) });
    try {
      const lookup = () => request(operation, input.data);
      res.json(await (monitor ? monitor.run(operation, input.data, lookup) : lookup()));
    }
    catch { res.status(502).json({ error: 'source_failed' }); }
  });
  mountMcp(app, () => createServer(monitor));
  return app;
}
