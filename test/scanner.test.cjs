'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const feed = require('../lib/po-feed');
const signals = require('../lib/signals');
const analyzer = require('../lib/analyzer');
const {scan} = require('../lib/scanner');

test('strict scanner options, default 85, unavailable feed', () => {
  for (const expiry of [null,undefined,'','15','29','61','60abc',['60']]) assert.equal(scan({expiry}).error,'bad_expiry');
  for (const threshold of ['64','91','085','80.5',['85']]) assert.equal(scan({expiry:'60',threshold}).error,'bad_threshold');
  assert.equal(scan({expiry:'30',market:'invalid'}).error,'bad_market');
  assert.deepEqual(scan({expiry:'30'}),{status:'offline',checked:0,match:null,threshold:85,market:'all',best:null,expiry:30});
});

test('scans all requested pairs for the selected duration, strongest first, no weak result', t => {
  const snapshot = {
    'EUR/USD':{live:true,payout:92,confidence:90},
    'AUD/NZD OTC':{live:true,payout:81},
    'EUR/CHF OTC':{live:true,payout:92},
    'USD/JPY':{live:false},
    'USD/TRY OTC':{live:true}
  };
  const now=Date.now();
  const ticks=Object.fromEntries(Object.keys(snapshot).map(pair=>[pair,{time:now}]));
  ticks['USD/TRY OTC'].time-=2100;
  feed.connected=true;
  t.after(()=>{feed.connected=false;});
  t.mock.method(feed,'getPrice',p=>ticks[p]);
  t.mock.method(signals,'getState',()=>snapshot);
  const analyze=t.mock.method(analyzer,'analyze',(pair,duration)=>{
    if (duration===300) return {available:false};
    return {available:true,pct:duration===60 ? 89 : pair.includes('OTC') ? 85 : 84,direction:'short'};
  });
  assert.equal(scan({expiry:'30',market:'regular'}).match,null);
  assert.equal(scan({expiry:'30',threshold:'86'}).best,85);
  const data=scan({expiry:'30'});
  assert.equal(data.checked,3);
  assert.equal(data.match.pair,'EUR/CHF OTC');
  assert.equal(data.match.direction,'short');
  assert.equal(data.match.score,85);
  assert.equal(data.match.expiry,30);
  assert.equal(analyze.mock.calls.length,3);
  assert.equal(scan({expiry:'60',market:'otc'}).match.score,89);
  assert.equal(scan({expiry:'300'}).status,'waiting');
  snapshot['EUR/CHF OTC'].live=false;
  assert.equal(scan({expiry:'30'}).match.pair,'AUD/NZD OTC');
  ticks['AUD/NZD OTC']={time:Date.now()};
  snapshot['AUD/NZD OTC'].payout=89;
  assert.equal(scan({expiry:'30'}).match.payout,89);
  feed.connected=false;
  assert.equal(scan({expiry:'30'}).match,null);
});

test('scanner matches manual candle calculations with gaps and history changes',t=>{
  analyzer.init();
  feed.connected=true;
  const pair='USD/NOK OTC', state={live:true,payout:90};
  const tick={time:Date.now()};
  t.after(()=>{feed.connected=false;feed._emit('disconnected',{});});
  t.mock.method(feed,'getPrice',()=>tick);
  t.mock.method(signals,'getState',()=>({[pair]:state}));
  const points=Array.from({length:2600},(_,i)=>[tick.time-5000*(2600-i),1.2+Math.cos(i)*0.004+(i%17)/10000,0])
    .filter((_,i)=>i%36!==4);
  feed._emit('historyPoints',{pair,points});
  for(const expiry of analyzer.EXPIRIES){
    assert.equal(scan({expiry:String(expiry)}).best,analyzer.analyze(pair,expiry,state).pct);
  }
  feed._emit('historyPoints',{pair,points:[[tick.time,2.4,0]]});
  assert.equal(scan({expiry:'60'}).best,analyzer.analyze(pair,60,state).pct);
});

test('candle aggregation keeps the latest valid close and fills only small gaps',t=>{
  analyzer.init();
  const pair='NZD/JPY OTC',state={live:true};
  feed.connected=true;
  t.after(()=>{feed.connected=false;feed._emit('disconnected',{});});
  const data=[],expected=[];
  const base=Date.now()-4000000;
  const start=Math.floor(base/15000)*15000;
  for(let i=0;i<241;i++){
    if(i===210 || i===211){expected.push(expected.at(-1));continue;}
    const close=80+Math.sin(i/5)*0.07+i/600;
    data.push([start+i*15000,close-0.03,0],[start+i*15000+500,close,0],[start+i*15000+1000,1,60000]);
    expected.push(close);
  }
  feed._emit('historyPoints',{pair,points:data});
  const {scoreSeries}=require('../lib/scoring');
  const target=scoreSeries(expected.slice(-200));
  const result=analyzer.analyze(pair,60,state);
  assert.equal(result.candles,241);
  for(const key of ['price','pct','rsi','ema9','ema21','adx'])assert.equal(result[key],target[key]);
  feed._emit('price',{pair,price:80,time:start+245*15000});
  assert.equal(analyzer.analyze(pair,60,state).reason,'warming_up');
});

test('scanner retries temporary API failures but stops for invalid settings', async () => {
  const vm = require('node:vm');
  const fs = require('node:fs');
  const nodes = new Map();
  function $(id) {
    if (!nodes.has(id)) nodes.set(id, {dataset:{},children:[],append(){},setAttribute(){}});
    return nodes.get(id);
  }
  const queue = ['session_unavailable','server_error','bad_market'];
  const ctx = {
    $, document:{createElementNS:()=>$('svg'),addEventListener(){}},
    window:{addEventListener(){}}, expiries:[], activeView:'scanner', sessionUser:{},
    Date, URLSearchParams, AbortController, timeLabel:String,
    api:async url=>{ctx.request=url; return {error:queue.shift()};}, setInterval(){},clearInterval(){},
    setTimeout(fn,ms){if(ms!==6500)ctx.next={fn,ms};},clearTimeout(){}
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/scanner.js'),'utf8'),ctx);
  $('scanAction').onclick();
  for(let i=0;i<2;i++){
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal($('scannerView').dataset.phase,'searching');
    assert.ok(ctx.next.ms>=3000);
    const retry=ctx.next.fn;
    ctx.next=null;
    await retry();
  }
  assert.equal($('scannerView').dataset.phase,'idle');
  assert.equal(ctx.next,null);
  assert.match(ctx.request,/expiry=30(&|$)/);
});
