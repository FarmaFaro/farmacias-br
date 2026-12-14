import {medicationIntent, nameChoices} from 'drogasil-cli/medication-catalog';

// Exercise the packaged name rules with only the retailer evidence offered to
// the two APIs. The packaged DCB and translation dictionary remain available.
export async function localDecision(query, options, evidence) {
  const start = performance.now();
  const documented = new Set(options.filter(option => option.name !== null).map(option => option.name));
  const index = {ingredient:new Map(), brand:new Map()};
  for (const name of documented) {
    const {sources} = evidence[name];
    if (sources.includes('marca no catálogo Drogasil')) index.brand.set(name, new Set([name]));
    if (sources.includes('princípio ativo no catálogo Drogasil')) index.ingredient.set(name, new Set([name]));
  }
  const intent = await medicationIntent(query, async () => index);
  let pick = null;
  if (intent.kind === 'ingredient' || intent.kind === 'brand') {
    if (documented.has(intent.name)) pick = intent.name;
  } else {
    const suffix = intent.suffix ? ' ' + intent.suffix : '';
    const identity = choice => suffix && choice.endsWith(suffix) ? choice.slice(0, -suffix.length) : choice;
    const suggestions = intent.suggestions.filter(choice => documented.has(identity(choice)));
    const choices = await nameChoices(query, {
      intentFor:async () => ({...intent, suggestions}),
      resolve:async name => {
        if (index.ingredient.has(name)) return {kind:'ingredient'};
        if (index.brand.has(name)) return {kind:'brand'};
        return {kind:'text'};
      },
    });
    if (choices.length === 1) pick = identity(choices[0]);
  }
  return {pick, ms:performance.now() - start};
}
