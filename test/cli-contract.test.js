import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import test from 'node:test';

const modules = fileURLToPath(new URL('../node_modules/', import.meta.url));
const reference = process.env.FARMACIAS_REFERENCE_ROOT ?? join(modules,'drogasil-cli');
const partners = ['paguemenos','drogariasaopaulo'];
function executable(root, name) {
  const pkg = JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
  return resolve(root,pkg.bin[name]);
}
function invoke(bin, args, expected = 0, nodeOptions = []) {
  const result = spawnSync(process.execPath,[...nodeOptions,bin,...args],{encoding:'utf8',timeout:15000});
  assert.equal(result.status,expected,[bin,...args,result.stderr].join(' '));
  return expected === 0 ? result.stdout : (result.stderr || result.stdout);
}
function commands(help,name) {
  return [...help.matchAll(new RegExp('^\\s*'+name+' ([a-z][\\w-]*)','gm'))].map(match=>match[1]);
}
function actions(usage,command) {
  const syntax = usage.trim().split('\n\n')[0];
  const start = syntax.slice(syntax.indexOf(command+' ')+command.length+1);
  return [...start.matchAll(/(?:^|\s\|\s)([a-z][a-z_-]*)\s+(?=[<[])/g)].map(match=>match[1]);
}
const referenceBin = executable(reference,'drogasil');
const commandNames = commands(invoke(referenceBin,['--help']),'drogasil');
assert.ok(commandNames.includes('snapshot') && commandNames.includes('stock'));

// Parity between chains is best effort. These tests list how each partner CLI
// differs from the Drogasil commands, as test diagnostics, and never fail.
for (const retailer of partners) {
  test(retailer+' public CLI differences from the Drogasil commands (report only)', async t => {
    const differences = [];
    const note = async (label, check) => {
      try { await check(); } catch (error) { differences.push(label+': '+String(error.message).split('\n')[0]); }
    };
    let bin, listed = [];
    await note('help', () => {
      bin = executable(join(modules,retailer+'-cli'),retailer);
      listed = commands(invoke(bin,['--help']),retailer);
    });
    if (bin) {
      await note('-h and help', () => assert.equal(invoke(bin,['-h']),invoke(bin,['help'])));
      await note('no arguments', () => invoke(bin,[],1));
      await note('unknown command', () => invoke(bin,['absent-command'],1));
      for (const command of commandNames) {
        if (!listed.includes(command)) { differences.push('lacks '+command); continue; }
        await note(command, async () => {
          const referenceHelp = invoke(referenceBin,[command,'--help']);
          const help = invoke(bin,[command,'--help']);
          const referenceModule = await import(pathToFileURL(join(dirname(referenceBin),'../src/commands',command+'.js')));
          const options = {json:{type:'boolean'},...referenceModule.options};
          const advertised = new Set(help.match(/--[a-z][a-z-]*/g));
          const missing = Object.keys(options).map(key=>'--'+key).filter(option=>!advertised.has(option)).sort();
          if (missing.length) differences.push(command+' lacks '+missing.join(' '));
          await note(command+' subcommands', () => assert.deepEqual(actions(help,command),actions(referenceHelp,command)));
          // Parse every advertised option. The final invalid option stops execution
          // before a catalog, stock or snapshot operation can reach the network.
          const args = Object.entries(options).filter(([name])=>advertised.has('--'+name))
            .flatMap(([name,option])=>option.type === 'boolean' ? ['--'+name] : ['--'+name,'sample']);
          await note(command+' options', () => assert.match(invoke(bin,[command,...args,'--farmacias-unknown-option'],1),
            /unknown option ['"]--farmacias-unknown-option['"]/i));
        });
      }
    }
    for (const difference of differences) t.diagnostic(retailer+' '+difference);
    t.diagnostic(retailer+': '+differences.length+' differences from the Drogasil commands');
  });
}

test('the shopper can reject a suggested name across the selected catalogs in the CLI', () => {
  const cli = fileURLToPath(new URL('../bin/farmacias.js', import.meta.url));
  const providers = new URL('../src/providers.js', import.meta.url).href;
  const fixture = `
    import {providers} from ${JSON.stringify(providers)};
    globalThis.fetch = () => { throw Error('Unexpected network request'); };
    providers.paguemenos.suggest = async () => ['loratadina 10 mg', 'desloratadina'];
    providers.drogariasaopaulo.suggest = async () => ['loratadina xarope'];
    delete providers.paguemenos.alternatives;
    delete providers.drogariasaopaulo.alternatives;
  `;
  const preload = 'data:text/javascript,' + encodeURIComponent(fixture);
  const run = (...flags) => JSON.parse(invoke(cli, ['suggest', 'loratadnia',
    '--retailers', 'paguemenos,drogariasaopaulo', ...flags], 0, ['--import',preload]));
  const declined = run('--declined-term', 'loratadina 10 mg');
  assert.deepEqual(declined.suggestions, ['desloratadina']);
  assert.deepEqual(declined.results.map(row => [row.retailerId, row.status]),
    [['paguemenos', 'suggestions'], ['drogariasaopaulo', 'no_suggestions']]);
  const full = run('--list-all', '--limit', '2');
  assert.deepEqual(full.suggestions, ['loratadina 10 mg', 'desloratadina']);
  assert.equal(full.nameChoice, undefined);
});
