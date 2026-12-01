import assert from 'node:assert/strict';
import test from 'node:test';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {gunzipSync} from 'node:zlib';
import {orderedChoices} from '../benchmarks/names/providers.mjs';
import {localDecision} from '../benchmarks/names/local-decision.mjs';

test('the local replay decides from the supplied names and can still decline a nonempty list', async () => {
  const evidence = Object.fromEntries(['prednisona','prednisolona'].map(name =>
    [name, {sources:['DCB','princípio ativo no catálogo Drogasil']}]));
  for (const round of [0,1]) {
    const pick = async (text,names) => (await localDecision(text,orderedChoices(names,evidence,1,round),evidence)).pick;
    assert.equal(await pick('predniso 20 mg',Object.keys(evidence)), null);
    assert.equal(await pick('predniso 20 mg',['prednisolona']), 'prednisolona');
    assert.equal(await pick('prednisona 20 mg',['prednisolona']), null);
    assert.equal(await pick('prednisona',[]), null);
  }
});

test('choice order varies within pairs while every decision stays inside its documented shortlist',()=>{
  const names=['prednisona','prednisolona'];
  const evidence=Object.fromEntries(names.map(name=>[name,{sources:['DCB']}]));
  const choices=round=>orderedChoices(names,evidence,1,round);
  assert.deepEqual(choices(0),choices(2));
  assert.deepEqual(choices(1),choices(3));
  assert.notDeepEqual(choices(0),choices(1));
  for (const round of [0,1]) {
    const rows=choices(round);
    assert.deepEqual(new Set(rows.map(r=>r.name)),new Set([null,...names]));
    assert.equal(new Set(rows.map(r=>r.id)).size,rows.length);
  }
});

test('the published measurement reproduces the denominators and distinguishes wrong choices from abstentions',()=>{
  const file=name=>fileURLToPath(new URL('../benchmarks/names/'+name,import.meta.url));
  const summary=JSON.parse(execFileSync(process.execPath,[file('report.mjs'),file('2026-11-28.json.gz')]));
  assert.equal(summary.scenarios,66);
  for (const p of Object.values(summary.providers))
    assert.equal(p.rightName+p.wrongName+p.missedAvailableName+p.rightClarification+p.errors,264);
  assert.equal(summary.providers.openai.attempts,236);
  assert.equal(summary.providers.jev.attempts,236);
  assert.equal(summary.providers.jev.categories.missing.wrongName,4);
  assert.equal(summary.providers.openai.categories.missing.wrongName,2);
  assert.equal(summary.providers.jev.categories.severe_fixed.missedAvailableName,0);
  assert.equal(summary.providers.jev.estimatedUSD,0.004554);
  assert.equal(summary.providers.openai.estimatedUSD,0.005454);
});

test('same-list replay preserves the recorded API choices and falls back to local clarification on an outage', t => {
  const file = name => fileURLToPath(new URL('../benchmarks/names/'+name,import.meta.url));
  const recorded = file('2026-11-28.json.gz');
  const report = path => JSON.parse(execFileSync(process.execPath,[file('report.mjs'),path,'--replay-local']));
  const replay = report(recorded);
  assert.equal(replay.localMode,'same_shortlist_replay');
  assert.equal(replay.providers.openai.rightName,148);
  assert.equal(replay.providers.jev.rightName,172);
  const dir = mkdtempSync(join(tmpdir(),'name-outage-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const batch = JSON.parse(gunzipSync(readFileSync(recorded)));
  for (const run of batch.runs) {
    if (!run.jev.skipped) run.jev = {error:'http_503'};
  }
  const path = join(dir,'outage.json');
  writeFileSync(path,JSON.stringify(batch));
  const outage = report(path);
  const policy = outage.fallbackAfterLocalClarification.jev;
  assert.ok(policy.providerCalls > 0 && policy.providerCalls < outage.providers.jev.attempts);
  assert.equal(policy.providerCalls,policy.providerFailures);
  for (const grade of ['rightName','wrongName','rightClarification','missedAvailableName','errors']) {
    assert.equal(policy[grade],outage.providers.local[grade]);
  }
});

test('a missing intended name is a retrieval miss even if the chooser declines every candidate',()=>{
  const file=name=>fileURLToPath(new URL('../benchmarks/names/'+name,import.meta.url));
  const audit=version=>JSON.parse(execFileSync(process.execPath,[file('local-report.mjs'),file('additional-cases.json'),
    file('replays/'+version+'-additional.json.gz')]));
  const before=audit('0.5.44'), after=audit('0.5.45');
  assert.equal(before.outcomes.wrongSuggestion,1);
  assert.deepEqual(after.retrieval,{found:19,expected:20});
  assert.deepEqual(after.outcomes,{correctSuggestion:19,appropriateClarification:6,missedSuggestion:1,wrongSuggestion:0});
  assert.deepEqual(after.misses.map(row=>row.query),['kefaleksinna']);
});
