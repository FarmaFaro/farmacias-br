// Score a captured local run without contacting the catalog or either inference API.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {gunzipSync} from 'node:zlib';

const [caseFile, captureFile] = process.argv.slice(2);
if (!caseFile || !captureFile) throw Error('Supply the cases and a captured catalog (JSON or JSON.gz).');
const caseBytes = await readFile(caseFile);
const cases = JSON.parse(caseBytes);
const bytes = await readFile(captureFile);
const capture = JSON.parse(captureFile.endsWith('.gz') ? gunzipSync(bytes) : bytes);
assert.equal(capture.caseDigest,createHash('sha256').update(caseBytes).digest('hex'));
assert.equal(capture.rows.length,cases.length);
const retrieval = {found:0, expected:0};
const outcomes = {correctSuggestion:0, appropriateClarification:0, missedSuggestion:0, wrongSuggestion:0};
const misses = [];
for (const [i,sample] of cases.entries()) {
  const {id,candidates,local} = capture.rows[i];
  assert.equal(id,i+1);
  for (const term of candidates) assert.ok(capture.evidence[term]?.sources?.length);
  assert.ok(local === null || candidates.includes(local));
  // For a controlled shortlist explicitly missing the target, abstention is
  // correct. For live retrieval, missing the target is an end-to-end miss.
  const target = sample.candidates && !sample.candidates.includes(sample.identity) ? null : sample.identity;
  if (!sample.candidates && target !== null) {
    retrieval.expected++;
    if (candidates.includes(target)) retrieval.found++;
  }
  if (target === local) {
    outcomes[target === null ? 'appropriateClarification' : 'correctSuggestion']++;
  } else {
    outcomes[local === null ? 'missedSuggestion' : 'wrongSuggestion']++;
    misses.push({query:sample.query,expected:target,suggested:local,candidates});
  }
}
console.log(JSON.stringify({capturedAt:capture.capturedAt,cases:cases.length,retrieval,outcomes,misses},null,2));
