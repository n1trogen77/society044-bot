const assert=require('node:assert/strict');
const test=require('node:test');
const demo=require('../lib/po-demo-bot');
test('Positive broker confirmation only. Client flags and mismatched accounts fail closed',()=>{
 const d={event:'successupdateBalance',modePresent:true,demo:true,balance:1234};
 assert(demo.confirmed(d));
 for(const patch of [{event:'successauth'},{modePresent:false},{demo:false},{balance:null},{identityPresent:true,matching:false},{currencyPresent:true,usd:false}])assert(!demo.confirmed({...d,...patch}))
});
test('fixed stakes after any outcome, independent strategies and expiry',()=>{
 const s=demo.initial(),m=s.select;s.start=1000;
 for(const p of [-100,0,-100,92]){
   m.pending={amount:m.next};demo.settle(m,p);assert.equal(m.next,100);assert.equal(s.reversal.next,100)
 }
 assert.equal(m.net,-108);assert.equal(m.dd,200);
 m.pending={amount:250};assert.throws(()=>demo.settle(m,230));
 assert(demo.within(s,60,1500));assert(!demo.within(s,60,86400000-30000));s.stop='manual';assert(!demo.within(s,60,2000))
});
test('V2 selection and reversal',()=>{
 const {filterV2:f}=require('../lib/demo-models'),a='AUD/CHF OTC';
 assert.equal(f('select',a,.3,.46,-1),'put');
 assert.equal(f('select',a,.7,.54,1),'call');
 assert.equal(f('select',a,.3,.46,1),null);
 assert.equal(f('select',a,.3,.44,-1),null);
 assert.equal(f('select',a,.7,.46,-1),null);
 assert.equal(f('reversal',a,.7,.46,1),'put');
 assert.equal(f('reversal',a,.7,.47,1),null);
 assert.equal(f('reversal','EUR/USD OTC',.7,.46,1),null);
 assert.equal(f('reversal',a,.7,.46,-1),null)
});
test('owner check for every endpoint',()=>{
 const routes=[],reg=(...args)=>routes.push(args);
 demo.mount({get:reg,post:reg},()=>{},()=>{});
 assert.equal(routes.length,3);
 for(const [,auth,gate] of routes){
  let pass=0,denied=0;
  for(const id of [undefined,0,2,'1x',1])gate({user:{user_id:id}},{set(){},sendStatus(n){assert.equal(n,403);denied++}},()=>pass++);
  assert.equal(pass,1);assert.equal(denied,4)
 }
});
test('mock demo transport, confirmation, stop and pending timer',async t=>{
 const db=require('../lib/db'),models=require('../lib/demo-models'),EventEmitter=require('events');
 const f=new EventEmitter(),sent=[],routes={};
 const simulated=Date.parse('2026-12-27T12:31:00Z');
 t.mock.timers.enable({apis:['Date','setInterval','setTimeout'],now:simulated});
 const env={RAILWAY_SERVICE_ID:'85449144-1e56-45a7-a726-86a1d778550a',RAILWAY_ENVIRONMENT_ID:'e9131c1c-b237-4a0e-ab94-e5fad4a5cb21',PO_FEED_UID:'111',PO_FEED_SSID:'fixture'};
 Object.assign(process.env,env);
 Object.assign(f,{ws:{readyState:1,url:'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket',send:v=>sent.push(JSON.parse(v.slice(2))[1])},ssid:'fixture',uid:111,connected:true,poNow:x=>x,status:()=> 'live',getPayout:()=>92});
 db.query=async()=>({rowCount:1});db.getOne=async()=>({data:demo.initial(),rev:0});
 models.load=async()=>({});models.predictV2=(_,h)=>h==='select'?'call':null;
 delete require.cache[require.resolve('../lib/po-demo-bot')];
 const worker=require('../lib/po-demo-bot');
 function reg(path,...handlers){routes[path]=handlers.at(-1)}
 worker.mount({get:reg,post:reg},()=>{},()=>{});
 await worker.start(f);
 const step=async()=>{
  t.mock.timers.tick(1000);
  f.emit('price',{pair:'EUR/USD OTC',asset:'EURUSD_otc',price:1,time:Date.now()});
  await new Promise(resolve=>setImmediate(resolve))
 };
 for(let i=0;i<165;i++)await step();assert.equal(sent.length,0);
 f.emit('accountMode',{event:'successupdateBalance',modePresent:true,demo:true,balance:10000});
 for(let i=0;i<180&&!sent.length;i++)await step();
 assert.equal(sent.length,1);const p=sent[0];assert.equal(p.isDemo,1);assert.equal(p.amount,100);
 f.emit('demoReceipt',{event:'successopenOrder',data:{...p,id:'a',openPrice:1}});
 f.emit('demoReceipt',{event:'successcloseOrder',data:{deals:[{id:'a',asset:p.asset,profit:-100,closePrice:.98}]}});
 await new Promise(resolve=>setImmediate(resolve));
 await routes['/api/demo24/stop']({query:{run:'v2'}},{json:s=>{assert.equal(s.stop,'manual');assert.equal(s.select.next,100);assert.equal(s.select.l,1);assert.equal(p.time,60)}});
 for(let i=0;i<100;i++)await step();assert.equal(sent.length,1);
});
test('evening resume only once, never with pending orders or after cutoff',()=>{
 const s=demo.initial(),now=Date.parse('2026-12-28T13:32Z'),end=Date.parse('2026-12-28T19:00Z');
 s.start=Date.parse('2026-12-27T14:11Z');s.select.w=10;s.stop='uncertain';
 assert(!demo.resumeOnce(s,now));s.stop='manual';
 assert(!demo.resumeOnce(s,end));s.reversal.pending={amount:100};
 assert(!demo.resumeOnce(s,now));s.reversal.pending=null;
 assert(demo.resumeOnce(s,now));assert.equal(s.select.w,10);
 assert(demo.within(s,60,end-63000));assert(!demo.within(s,60,end-62000));
 assert(!demo.within(s,60,end+1));s.stop='manual';assert(!demo.resumeOnce(s,now+60000))
});
