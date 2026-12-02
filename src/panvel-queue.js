import {DatabaseSync} from 'node:sqlite';
import {mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname, join} from 'node:path';
import {randomUUID} from 'node:crypto';

export const defaultQueuePath = join(homedir(), '.panvel-cli', 'queue.sqlite');

export class PanvelQueue {
  constructor(path = defaultQueuePath) {
    mkdirSync(dirname(path), {recursive:true, mode:0o700});
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL,
        state TEXT NOT NULL, input TEXT, baseline TEXT, result TEXT, ended INTEGER
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_per_shopper ON jobs(owner) WHERE ended IS NULL;
      CREATE TABLE IF NOT EXISTS control (id INTEGER PRIMARY KEY CHECK(id=1), reason TEXT, identity TEXT);
      INSERT OR IGNORE INTO control(id) VALUES (1);
    `);
  }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result=fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  prune() { this.db.prepare('DELETE FROM jobs WHERE ended < ?').run(Date.now()-3600_000); }
  control() { return this.db.prepare('SELECT reason,identity FROM control WHERE id=1').get(); }
  enqueue(owner,input) {
    return this.atomic(()=>{
      this.prune();
      if(this.control().reason) return {status:'panvel_paused'};
      const existing=this.db.prepare('SELECT id FROM jobs WHERE owner=? AND ended IS NULL').get(owner);
      if(existing) return {status:'already_pending',jobId:existing.id};
      const {n}=this.db.prepare('SELECT count(*) AS n FROM jobs WHERE ended IS NULL').get();
      if(n>=100) return {status:'queue_full'};
      const id=randomUUID();
      this.db.prepare("INSERT INTO jobs(id,owner,state,input) VALUES(?,?,'queued',?)").run(id,owner,JSON.stringify(input));
      return {status:'queued',jobId:id};
    });
  }
  status(owner,id) {
    const row=this.db.prepare('SELECT state,result FROM jobs WHERE id=? AND owner=? AND (ended IS NULL OR ended>=?)').get(id,owner,Date.now()-3600_000);
    if(!row) return {status:'unknown_job'};
    if(row.result) return JSON.parse(row.result);
    return {status:this.control().reason?'panvel_paused':row.state,jobId:id};
  }
  active() {return this.db.prepare("SELECT * FROM jobs WHERE state='running'").get();}
  claim() {
    return this.atomic(()=>{
      if(this.control().reason || this.active())return null;
      return this.db.prepare("UPDATE jobs SET state='running' WHERE seq=(SELECT min(seq) FROM jobs WHERE state='queued') RETURNING *").get();
    });
  }
  pinIdentity(identity) {
    const result = this.db.prepare('UPDATE control SET identity=? WHERE id=1 AND (identity IS NULL OR identity=?)')
      .run(identity, identity);
    if (!result.changes) throw Error('Basket identity changed');
  }
  remember(id,checkpoint) {
    this.atomic(()=>{
      this.pinIdentity(checkpoint.identity);
      this.db.prepare('UPDATE jobs SET baseline=? WHERE id=?').run(JSON.stringify(checkpoint),id);
    });
  }
  finish(id,result) {
    this.db.prepare("UPDATE jobs SET state='finished',ended=?,result=?,input=NULL,baseline=NULL WHERE id=? AND state='running'")
      .run(Date.now(),JSON.stringify(result),id);
  }
  pause(reason) {
    this.db.prepare('UPDATE control SET reason=? WHERE id=1').run(reason);
  }
  resume() {this.db.prepare('UPDATE control SET reason=NULL WHERE id=1').run();}
  close() {this.db.close();}
}
