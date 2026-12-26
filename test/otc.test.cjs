'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {gunzipSync}=require('node:zlib');
const {recorder,bucket}=require('../lib/otc-archive');
const {randomUUID}=require('node:crypto');

function setup(put,limit=1000) {
  let now=Date.UTC(2026,1,1);
  const feed=Object.assign(new EventEmitter(),{
    connected:true,poNow:t=>t+3600000,getPayout:()=>92,payoutAge:()=>7,status:()=>'live'
  });
  const files=[];
  const log={info(){},warn(){},error(){}};
  const r=recorder(feed,put||((key,body)=>files.push({key,body})),{now:()=>now,limit,log});
  const price=(fields={})=>feed.emit('price',{pair:'EUR/USD OTC',time:feed.poNow(++now)-5.25,price:1.12345,privateValue:'omit',...fields});
  return {r,feed,files,price,advance:n=>now+=n,now:()=>now};
}
test('Only OTC feed ticks, timestamps, payout and source quality survive compression',async()=>{
  const {r,feed,files,price,now}=setup();
  const base=now();
  price();price({time:feed.poNow(base+1)-5.25});
  price({pair:'EUR/USD'});price({price:NaN});price({time:base});price({time:feed.poNow(base+9999)});
  feed.emit('historyPoints',{pair:'EUR/USD OTC',points:[[base,1,0]]});
  feed.connected=false;price();feed.connected=true;feed.emit('connected');
  feed.getPayout=()=>null;feed.status=()=>'closed';
  price();await r.stop();
  assert.equal(files.length,1);
  assert.match(files[0].key,/^v1\/2026-02-01\/00\/.*\.json\.gz$/);
  const raw=gunzipSync(files[0].body).toString();
  assert(!raw.includes('omit'));
  const {ticks}=JSON.parse(raw);
  assert.equal(ticks.length,2);
  assert.deepEqual(ticks[0].slice(0,8),[base-4.25,base+1,'EUR/USD OTC',1.12345,92,true,base+3600000-4.25,7]);
  assert.equal(ticks[1][4],null);assert.equal(ticks[1][5],false);
  assert.notEqual(ticks[0][8],ticks[1][8]);
  assert.equal(feed.listenerCount('price'),0);
});
test('Retry keeps the original key, preserves order and bounds the backlog',async()=>{
  const writes=[];
  const {r,price,advance}=setup(async(key,body)=>{
    writes.push({key,body});if(writes.length===1)throw Error('offline');
  },3);
  price();price();await r.flush();
  assert.equal(r.status().written,0);assert.equal(r.status().errors,1);
  price();price();await r.flush();assert.equal(writes.length,1);
  advance(31000);await r.flush();
  assert.deepEqual(writes[1],writes[0]);assert.notEqual(writes[1].key,writes[2].key);
  assert.equal(r.status().written,3);assert.equal(r.status().dropped,1);
  assert.equal(r.status().buffered,0);await r.stop();
});
test('A shutdown during an upload flushes the remaining partial file once',async()=>{
  let resume,start;
  const gate=new Promise(resolve=>resume=resolve);
  const began=new Promise(resolve=>start=resolve);
  const {r,price}=setup(async()=>{start();await gate});
  price();const send=r.flush();await began;
  price();const stop=r.stop();resume();await Promise.all([send,stop]);
  assert.equal(r.status().files,2);assert.equal(r.status().written,2);
});
test('Private S3 client signs binary PUT and fails on HTTP errors', async t=>{
  assert.equal(bucket({}),null);
  const put=bucket({OTC_ACCESS_KEY_ID:randomUUID(),OTC_SECRET_ACCESS_KEY:randomUUID(),OTC_REGION:'auto',OTC_ENDPOINT:'https://test.invalid',OTC_BUCKET:'bucket-name'});
  const data=Buffer.from([0,5,255,41]);let code=503;
  t.mock.method(global,'fetch',async req=>{
    assert.equal(req.method,'PUT');assert.equal(req.url,'https://bucket-name.test.invalid/test.json.gz');
    assert.match(req.headers.get('authorization'),/^AWS4-HMAC-SHA256/);
    assert.deepEqual(Buffer.from(await req.arrayBuffer()),data);
    return new Response(null,{status:code});
  });
  await assert.rejects(put('test.json.gz',data),/Upload failed/);
  code=200;await put('test.json.gz',data);
});
