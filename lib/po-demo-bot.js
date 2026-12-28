'use strict';
// SOCIETY 044. One bounded demo run. Socket.IO transport and authentication
// are shared with po-feed. No console commands, arbitrary URLs or live fallback.
const {query,getOne,getAll}=require('./db');
const {predictV2,load}=require('./demo-models');
const url='wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket';
const DAY=86400000, strategies=['select','reversal'], key='owner1-v2-20261227', oldKey='owner1-20261227';
const launchUntil=Date.parse('2026-12-27T15:00:00Z');
const evening=Date.parse('2026-12-28T19:00:00Z');
const endOf=s=>s.resumedAt?evening:s.start+DAY;
function resumeOnce(s,now){
 if(s.stop!=='manual'||s.resumedAt||!(s.start>0)||now<Date.parse('2026-12-28T13:31:00Z')||now+185000>=evening)return false;
 if(strategies.some(k=>s[k].pending||s[k].next!==100))return false;
 s.resumedAt=now;s.stop='';
 return true
}
const fresh=()=>({next:100,w:0,l:0,r:0,net:0,peak:0,dd:0,pending:null});
const initial=()=>({start:0,stop:'',select:fresh(),reversal:fresh(),recent:[]});
function settle(m,profit){
 if(!Number.isFinite(profit)||!m.pending)throw Error('invalid settlement');
 if(m.pending.amount!==100)throw Error('invalid demo stake');
 m.next=100;
 if(profit>0)m.w++;
 else if(profit<0)m.l++;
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
function within(s,h,now){return s.start>0&&!s.stop&&now>=s.start&&now+(h+2)*1000<endOf(s)}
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
 s.end=s.start?endOf(s):0;s.now=Date.now();
 if(blocked)s.stop='error';
 return s
}
function cancel(){return serial(()=>stop('manual'))}
async function open(h,signal,socket){
 if(!strategies.includes(h))return;
 const m=state[h], now=Date.now(), {pair,asset,action,t}=signal;
 const safe=()=>!blocked&&verified===socket&&ready(feed,socket)&&within(state,60,Date.now())&&
   Date.now()-t<=3000&&eligible(feed,pair,Date.now())&&balance>=100&&m.next===100;
 if(!safe()||m.pending)return;
 if(strategies.some(k=>state[k].pending&&!state[k].pending.id)){
   // Never send two unacknowledged orders. Drop stale signals after 3s.
   if(now-t<2920)setTimeout(()=>serial(()=>open(h,signal,socket)),80);
   return
 }
 const amount=100,requestId=now;
 if(m.next!==100||!/^[A-Z]{6}_otc$/.test(asset)||!['call','put'].includes(action))return;
 m.pending={h:60,strategy:h,asset,action,amount,requestId,at:now,payout:feed.getPayout(pair)};
 await save(); // No retry after an ambiguous acknowledgement or a crash.
 if(!safe()){m.pending=null;return save()}
 socket.send('42'+JSON.stringify(['openOrder',{asset,amount,action,isDemo:1,requestId,optionType:100,time:60}]));
 console.log('[Demo24] requested',h)
}
async function receipt(event,d){
 if(!d)return;
 if(event==='failopenOrder'&&strategies.some(h=>state[h].pending&&!state[h].pending.id))return stop('rejected');
 if(event==='successopenOrder'){
  const h=strategies.find(k=>state[k].pending&&!state[k].pending.id);
  if(!h)return;
  const p=state[h].pending;
  if(!d.id||String(d.requestId)!==String(p.requestId)||d.asset!==p.asset||
   Number(d.amount)!==p.amount||(d.isDemo!=null&&!isDemo(d.isDemo)))return stop('mismatch');
  p.id=String(d.id);p.open=Number(d.openPrice);await save();console.log('[Demo24] confirmed',h)
 }
 if(event==='successcloseOrder'&&Array.isArray(d.deals))for(const deal of d.deals){
  const h=strategies.find(k=>state[k].pending?.id&&state[k].pending.id===String(deal.id));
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
 if(!weights||!socket||blocked||state.stop||!ready(feed,socket)||!within(state,60,now))return;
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
 // SELECT tests the first eligible pair only. REVERSAL independently
 // watches AUD/CHF even if another pair arrived earlier in this slot.
 if(sec%68||sec%3600>=3533)return;
 for(const h of strategies){
  if(h==='reversal'&&pair!=='AUD/CHF OTC')continue;
  if(slots[h]===sec||queued.has(h)||state[h].pending)continue;
  if(!slots[h])console.log('[Demo24] scan ready',h);
  slots[h]=sec;
  const action=predictV2(weights,h,pair,z);
  if(!action)continue;
  queued.add(h);
  console.log('[Demo24] eligible',h);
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
 // Retire the earlier run before arming V2. Rev ownership prevents
 // the old process from reserving another order during a rolling deploy.
 const retired=await query("UPDATE demo24_runs SET data=data || jsonb_build_object('stop','retired'::text), rev=rev+1 WHERE k=$1 AND COALESCE(data->>'stop','')='' RETURNING data",[oldKey]);
 if(retired.rowCount)console.log('[Demo24] previous run retired', [30,60].filter(h=>retired.rows?.[0]?.data[h]?.pending).length,'pending');
 await query('INSERT INTO demo24_runs VALUES($1,0,$2) ON CONFLICT DO NOTHING',[key,JSON.stringify(initial())]);
 const r=await getOne('SELECT * FROM demo24_runs WHERE k=$1',[key]);
 state=r.data;revision=r.rev;
 if(resumeOnce(state,Date.now())){
   await save();
   console.log('[Demo24] V2 resumed until',new Date(evening).toISOString());
 }
 if(state.stop||state.start&&Date.now()>=endOf(state))return;
 if(strategies.some(h=>state[h].pending))return stop('uncertain');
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
      state.start=Date.now();await save();console.log('[Demo24] V2 started',new Date(state.start).toISOString())
    }
   });
   return
  }
  if(strategies.some(h=>{
    const p=state[h].pending;
    return p&&now-p.at>(p.id?80:12)*1000
  }))return serial(()=>stop('uncertain'));
  if(now>=endOf(state)&&!strategies.some(h=>state[h].pending))serial(()=>stop('finished'))
 },1000);
 timer.unref()
}
function mount(app,auth,limit){
 const owner=(req,res,next)=>{
  res.set('Cache-Control','private, no-store');
  if(String(req.user?.user_id)!=='1')return res.sendStatus(403);
  next()
 };
 app.get('/api/demo24',auth,owner,limit,async(req,res)=>{
  if(req.query.run!=='previous')return res.json(snapshot());
  try{
   const r=await getOne('SELECT data FROM demo24_runs WHERE k=$1',[oldKey]);
   if(!r)return res.status(404).json({error:'missing'});
   const previous=r.data;
   previous.end=previous.start+DAY;previous.now=Date.now();
   previous.loaded=false;previous.stop=previous.stop||'retired';
   res.json(previous)
  }catch{res.status(503).json({error:'history'})}
 });
 app.post('/api/demo24/stop',auth,owner,limit,async(req,res)=>{
  if(req.query?.run!=='v2'||!active)return res.status(409).json({error:'inactive'});
  await cancel();res.json(snapshot())
 });
 app.get('/api/demo24/history',auth,owner,limit,async(req,res)=>{
  try{
   const rows=await getAll('SELECT data FROM demo24_history WHERE k=$1 ORDER BY (data->>\'at\')::bigint',[req.query.run==='previous'?oldKey:key]);
   res.json(rows.map(x=>x.data))
  }catch{res.status(503).json({error:'history'})}
 })
}
module.exports={mount,start:f=>init(f).catch(()=>{blocked=true;console.error('[Demo24] initialization failed')}),initial,settle,confirmed,within,resumeOnce};
