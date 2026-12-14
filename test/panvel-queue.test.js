import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const supported = Number(process.versions.node.split('.')[0]) >= 22;
test('queue isolates shoppers, serializes claims and persists recovery and expiry pauses', {skip:!supported}, async t => {
  const {PanvelQueue} = await import('../src/panvel-queue.js');
  const {PanvelWorker} = await import('../src/panvel-worker.js');
  const dir = await mkdtemp(join(tmpdir(),'pharmacy-queue-'));
  const file = join(dir,'queue.sqlite');
  let queue = new PanvelQueue(file);
  t.after(async () => {queue.close(); await rm(dir,{recursive:true,force:true});});
  const input = {sku:'42',quantity:2,zipcode:'90010-190'};
  const first = queue.enqueue('one',input).jobId;
  const second = queue.enqueue('two',input).jobId;
  assert.deepEqual(queue.enqueue('one',input),{status:'already_pending',jobId:first});
  assert.equal(queue.status('two',first).status,'unknown_job');
  assert.equal(queue.claim().id,first);
  assert.equal(queue.claim(),null);
  const baseline = {identity:'account-basket',fingerprint:'original'};
  queue.remember(first,baseline);
  queue.close();
  queue = new PanvelQueue(file);
  let expired = true;
  const checked = [], reasons = [];
  const api = {
    async checkpoint(expected) {
      checked.push(expected);
      if (expired) throw Error('HTTP 401');
      if (expected) assert.deepEqual(expected, baseline);
      return baseline;
    },
    async origin() {return {};},
    async quote() {throw Error('Product unavailable');},
  };
  const worker = new PanvelWorker(queue,{api,notify:async reason => reasons.push(reason)});
  assert.equal(await worker.recover(),false);
  assert.deepEqual(reasons,['login_required']);
  assert.equal(queue.status('two',second).status,'panvel_paused');
  assert.equal(queue.claim(),null);
  expired=false;
  assert.equal(await worker.recover({resume:true}),true);
  assert.equal(queue.status('one',first).status,'interrupted');
  assert.equal(queue.status('two',second).status,'queued');
  assert.equal(await worker.next(),true);
  assert.deepEqual(queue.status('two',second),{status:'quote_failed',basketRestored:true});
  const third = queue.enqueue('one',input).jobId;
  assert.equal(await worker.next(),true);
  assert.deepEqual(queue.status('one',third),{status:'quote_failed',basketRestored:true});
  assert.deepEqual(checked,[baseline,baseline,undefined,baseline,undefined,baseline]);
});
