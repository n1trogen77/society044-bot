'use strict';
// SOCIETY 044. One bounded demo run. Socket.IO transport and authentication
// are shared with po-feed. No console commands, arbitrary URLs or live fallback.
const {query,getOne,getAll}=require('./db');
const {predict,load}=require('./demo-models');
const url='wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket';
const DAY=86400000, hours=[30,60], key='owner1-20261227';
const launchUntil=Date.parse('2026-12-27T13:30:00Z');
const fresh=()=>({next:100,w:0,l:0,r:0,net:0,peak:0,dd:0,pending:null});
const initial=()=>({start:0,stop:'',30:fresh(),60:fresh(),recent:[]});
function settle(m,profit){
 if(!Number.isFinite(profit)||!m.pending)throw Error('invalid settlement');
 if(profit>0){m.w++;m.next=100}
 else if(profit<0){m.l++;m.next=m.pending.amount===100?250:100}
 else m.r++;
 m.net=Math.round((m.net+profit)*100)/100;
 m.peak=Math.max(m.peak,m.net);m.dd=Math.max(m.dd,+(m.peak-m.net).toFixed(2));
 m.pending=null;
}
const isDemo=v=>v===true||v===1||v==='1';
function confirmed(d){
 return d.event==='successupdateBalance'&&d.demo&&d.modePresent&&
  (!d.identityPresent||d.matching)&&(!d.currencyPresent||d.usd)&&Number.isFinite(d.balance)&&d.balance>=0
}
function ready(f,socket){
 return f.connected&&socket&&f.ws===socket&&socket.readyState===1&&socket.url===url&&
   f.uid>0&&String(f.uid)===process.env.PO_FEED_UID&&f.ssid===process.env.PO_FEED_SSID&&!!f.ssid;
}
function eligible(f,pair,now){
 const p=f.getPayout(pair);
 return Number.isFinite(p)&&p>=90&&p<=100&&f.status(pair,now)==='live'
}
function within(s,h,now){return s.start>0&&!s.stop&&now>=s.start&&now+(h+2)*1000<s.start+DAY}
let state=initial(),revision=0,weights,verified=null,balance=0,feed,active=false,blocked=false;
let queue=Promise.resolve();
const tapes=new Map(), slots={}, queued=new Set();
function serial(fn){
 queue=queue.then(fn).catch(()=>{blocked=true;console.error('[Demo24] blocked: state or transport error')});
 return queue
}
async function save(){
 const r=await query('UPDATE demo24_runs SET data=$1, rev=rev+1 WHERE k=$2 AND rev=$3',[JSON.stringify(state),key,revision]);
 if(r.rowCount!==1)throw Error('stale process');
 revision++
}
async function stop(reason){
 if(!state.stop){state.stop=reason;await save();console.log('[Demo24] stop',reason)}
}
function snapshot(){
 const s=structuredClone(state);
 s.verified=!!(verified&&ready(feed,verified));s.loaded=!!weights;
 s.end=s.start?s.start+DAY:0;s.now=Date.now();
 if(blocked)s.stop='error';
 return s
}
function cancel(){return serial(()=>stop('manual'))}
async function open(h,signal,socket){
 const m=state[h], now=Date.now(), {pair,asset,action,t}=signal;
 const safe=()=>!blocked&&verified===socket&&ready(feed,socket)&&within(state,h,Date.now())&&
   Date.now()-t<=3000&&eligible(feed,pair,Date.now())&&balance>=m.next;
 if(!safe()||m.pending||hours.some(k=>state[k].pending&&!state[k].pending.id))return;
 const amount=m.next,requestId=now;
 if(![100,250].includes(amount)||!/^[A-Z]{6}_otc$/.test(asset)||!['call','put'].includes(action))return;
 m.pending={h,asset,action,amount,requestId,at:now,payout:feed.getPayout(pair)};
 await save(); // No retry after an ambiguous acknowledgement or a crash.
 if(!safe()){m.pending=null;return save()}
 socket.send('42'+JSON.stringify(['openOrder',{asset,amount,action,isDemo:1,requestId,optionType:100,time:h}]));
 console.log('[Demo24] requested',h)
}
async function receipt(event,d){
 if(!d)return;
 if(event==='failopenOrder'&&hours.some(h=>state[h].pending&&!state[h].pending.id))return stop('rejected');
 if(event==='successopenOrder'){
  const h=hours.find(k=>state[k].pending&&!state[k].pending.id);
  if(!h)return;
  const p=state[h].pending;
  if(!d.id||String(d.requestId)!==String(p.requestId)||d.asset!==p.asset||
   Number(d.amount)!==p.amount||(d.isDemo!=null&&!isDemo(d.isDemo)))return stop('mismatch');
  p.id=String(d.id);p.open=Number(d.openPrice);await save();console.log('[Demo24] confirmed',h)
 }
 if(event==='successcloseOrder'&&Array.isArray(d.deals))for(const deal of d.deals){
  const h=hours.find(k=>state[k].pending?.id&&state[k].pending.id===String(deal.id));
  if(!h)continue;
  const m=state[h],p=m.pending,profit=Number(deal.profit);
  if(deal.asset!==p.asset||deal.profit==null||deal.profit===''||!Number.isFinite(profit)||
    Math.abs(profit)>p.amount||(deal.isDemo!=null&&!isDemo(deal.isDemo)))return stop('mismatch');
  const row={...p,profit,close:Number(deal.closePrice),closed:Date.now()};
  await query('INSERT INTO demo24_history(k,deal,data) VALUES($1,$2,$3)',[key,p.id,JSON.stringify(row)]);
  settle(m,profit);state.recent.unshift(row);state.recent.length=Math.min(20,state.recent.length);
  await save();console.log('[Demo24] settled',h)
 }
}
function tick({pair,asset,time,price}){
 const now=Date.now(), socket=verified;
 if(!weights||!socket||blocked||state.stop||!ready(feed,socket)||!within(state,30,now))return;
 if(!/^[A-Z]{3}\/[A-Z]{3} OTC$/.test(pair)||asset!==pair.replace('/','').replace(' OTC','_otc'))return;
 const ms=time-(feed.poNow(now)-now);
 if(!(ms<=now&&ms>=now-5000&&price>0&&Number.isFinite(price)))return;
 let z=tapes.get(pair),last=z?.t.at(-1);
 if(last>=ms)return;
 if(!z||ms-last>2000||feed.status(pair,now)!=='live'){
  z={t:[],p:[],start:[],since:ms};tapes.set(pair,z)
 }
 z.t.push(ms);z.p.push(price);z.start.push(0);
 while(z.t[0]<ms-125000){z.t.shift();z.p.shift();z.start.shift()}
 if(ms-z.since<122000||!eligible(feed,pair,now))return;
 const sec=Math.floor(now/1000);
 for(const h of hours){
  if(sec%(h+8)||sec%3600>=3600-h-7||slots[h]===sec||queued.has(h)||state[h].pending||!within(state,h,now))continue;
  const action=predict(weights,h,pair,z);
  if(!action)continue;
  slots[h]=sec;queued.add(h);
  setTimeout(()=>serial(()=>open(h,{pair,asset,action,t:now},socket)).finally(()=>queued.delete(h)),2000)
 }
}
async function init(f){
 if(process.env.RAILWAY_SERVICE_ID!=='85449144-1e56-45a7-a726-86a1d778550a'||
    process.env.RAILWAY_ENVIRONMENT_ID!=='e9131c1c-b237-4a0e-ab94-e5fad4a5cb21')return;
 feed=f;
 const reset=()=>{verified=null;tapes.clear();balance=0};
 f.on('disconnected',reset);
 f.on('error',reset);
 f.on('accountMode',d=>{
  if((d.modePresent&&!d.demo)||(d.identityPresent&&!d.matching)||(d.currencyPresent&&!d.usd)){
   reset();blocked=true;console.error('[Demo24] account mismatch');return
  }
  if(d.event!=='successupdateBalance')return;
  if(!confirmed(d)||!ready(f,f.ws)){reset();return}
  if(!verified)console.log('[Demo24] verified demo');
  verified=f.ws;balance=d.balance
 });
 await query('CREATE TABLE IF NOT EXISTS demo24_runs(k text PRIMARY KEY, rev integer NOT NULL,data jsonb NOT NULL); CREATE TABLE IF NOT EXISTS demo24_history(k text NOT NULL,deal text NOT NULL,data jsonb NOT NULL,PRIMARY KEY(k,deal))');
 await query('INSERT INTO demo24_runs VALUES($1,0,$2) ON CONFLICT DO NOTHING',[key,JSON.stringify(initial())]);
 const r=await getOne('SELECT * FROM demo24_runs WHERE k=$1',[key]);
 state=r.data;revision=r.rev;
 if(state.stop||state.start&&Date.now()>=state.start+DAY)return;
 if(hours.some(h=>state[h].pending))return stop('uncertain');
 if(!state.start&&Date.now()>launchUntil)return stop('expired');
 weights=await load();
 console.log('[Demo24] models ready');
 active=true;
 f.on('demoReceipt',({event,data})=>{if(verified&&ready(f,verified))serial(()=>receipt(event,data))});
 f.on('price',tick);
 const timer=setInterval(()=>{
  if(blocked||state.stop){clearInterval(timer);return}
  const now=Date.now();
  if(!state.start){
   if(now>launchUntil)return serial(()=>stop('expired'));
   if(verified&&ready(f,verified))serial(async()=>{
    if(!state.start&&!state.stop&&verified&&ready(f,verified)){
      state.start=Date.now();await save();console.log('[Demo24] started',new Date(state.start).toISOString())
    }
   });
   return
  }
  if(hours.some(h=>{
    const p=state[h].pending;
    return p&&now-p.at>(p.id?h+20:12)*1000
  }))return serial(()=>stop('uncertain'));
  if(now>=state.start+DAY&&!hours.some(h=>state[h].pending))serial(()=>stop('finished'))
 },1000);
 timer.unref()
}
function mount(app,auth,limit){
 const owner=(req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  if(String(req.user?.user_id)!=='1')return res.sendStatus(403);
  next()
 };
 app.get('/api/demo24',auth,owner,limit,(_,res)=>res.json(snapshot()));
 app.post('/api/demo24/stop',auth,owner,limit,async(_,res)=>{
  if(!active)return res.status(409).json({error:'inactive'});
  await cancel();res.json(snapshot())
 });
 app.get('/api/demo24/history',auth,owner,limit,async(_,res)=>{
  try{
   const rows=await getAll('SELECT data FROM demo24_history WHERE k=$1 ORDER BY (data->>\'at\')::bigint',[key]);
   res.json(rows.map(x=>x.data))
  }catch{res.status(503).json({error:'history'})}
 })
}
module.exports={mount,start:f=>init(f).catch(()=>{blocked=true;console.error('[Demo24] initialization failed')}),initial,settle,confirmed,within};
