import {basketCheckpoint, quoteStock, resolveOrigin} from 'panvel-cli';

// After SIGKILL the CLI's existing basket lock becomes stale after 30 seconds.
async function reopenedCheckpoint(expected) {
  const deadline=Date.now()+45000;
  for(;;){
    try{return await basketCheckpoint(expected);}
    catch(error){
      if(error.code!=='ELOCKED'||Date.now()>=deadline)throw error;
      await new Promise(resolve=>setTimeout(resolve,2500));
    }
  }
}
const live = {checkpoint:reopenedCheckpoint, quote:quoteStock, origin:resolveOrigin};
function needsLogin(error) {
  for(let e=error;e;e=e.cause) if(/sessão autenticada|HTTP 401/.test(e.message))return true;
  return false;
}

function publicQuote(data,checkedAt) {
  const prices=data.prices;
  return {status:data.status, retailer:'Panvel', checkedAt, items:data.items, radiusKm:data.ranking?.radiusKm,
    price:prices?{currency:prices.currency,total:prices.total,scope:'farmafaro_account',
      label:'Preço cotado na conta FarmaFaro. Descontos pessoais podem variar.'}:null,
    branches:data.options.map(s=>({id:s.id,name:s.name,city:s.address?.city??null,street:s.address?.street??null,
      distanceKm:s.distanceKm??null,pickup:s.promiseText??null,timing:s.timing})),
    municipalities:data.municipalities?.map(m=>({city:m.city,state:m.state,status:m.status}))};
}

export class PanvelWorker {
  constructor(queue,{api=live, notify=reason=>console.error('Panvel queue paused:',reason)}={}) {
    this.queue=queue; this.api=api; this.notify=notify;
  }
  async pause(error) {
    const reason=needsLogin(error)?'login_required':'basket_verification_failed';
    this.queue.pause(reason);
    await this.notify(reason);
  }
  async recover({resume=false}={}) {
    const control=this.queue.control();
    if(control.reason && !resume)return false;
    const job=this.queue.active();
    if(!job && !resume)return true;
    try {
      const checkpoint=await this.api.checkpoint(job?.baseline?JSON.parse(job.baseline):undefined);
      this.queue.pinIdentity(checkpoint.identity);
      if(job)this.queue.finish(job.id,{status:'interrupted',basketRestored:true});
      if(resume)this.queue.resume();
      return true;
    }catch(error){await this.pause(error);return false;}
  }
  async next() {
    const job=this.queue.claim();
    if(!job)return false;
    const input=JSON.parse(job.input);
    let baseline;
    try {
      baseline=await this.api.checkpoint();
      this.queue.remember(job.id,baseline);
    }catch(error){await this.pause(error);return false;}
    let quote, failure;
    try {
      const origin=await this.api.origin(input.zipcode?{cep:input.zipcode}:{lat:input.coordinates.latitude,lon:input.coordinates.longitude});
      quote=publicQuote(await this.api.quote(input.sku,{quantity:input.quantity,origin,radiusKm:input.radiusKm,expectedCart:baseline}),new Date().toISOString());
    }catch(error){failure=error;}
    // Reopen after the quoting browser has closed. Never deliver a result before this check.
    try {await this.api.checkpoint(baseline);}
    catch(error){await this.pause(error);return false;}
    if(failure && needsLogin(failure)){await this.pause(failure);return false;}
    this.queue.finish(job.id,failure?{status:'quote_failed',basketRestored:true}:{...quote,basketRestored:true});
    return true;
  }
}
