#!/usr/bin/env node
import {setTimeout as delay} from 'node:timers/promises';
import {PanvelQueue} from '../src/panvel-queue.js';
import {PanvelWorker} from '../src/panvel-worker.js';
import {createMonitoring} from '../src/monitoring.js';

const queue=new PanvelQueue(process.env.FARMAFARO_PANVEL_DB);
const monitor=createMonitoring(process.env.FARMACIAS_SENTRY_DSN);
const worker=new PanvelWorker(queue,{notify(reason){
  console.error('Panvel queue paused:',reason);
  monitor?.panvelPause(reason);
}});
let stopping=false;
process.on('SIGTERM',()=>{stopping=true;});
process.on('SIGINT',()=>{stopping=true;});
try {
  const resuming=process.argv.includes('--resume');
  const recovered=await worker.recover({resume:resuming});
  if(resuming){stopping=true;process.exitCode=recovered?0:1;}
  let lastPrune=0;
  while(!stopping) {
    if(Date.now()-lastPrune>60000){queue.prune();lastPrune=Date.now();}
    if(!await worker.next())await delay(500);
  }
} finally {queue.close();await monitor?.close();}
