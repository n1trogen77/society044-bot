'use strict';
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const gzip = promisify(require('node:zlib').gzip);
const { AwsClient } = require('aws4fetch');

// Only quote data crosses this boundary. No Telegram identifiers, sessions,
// full feed messages, account balances or synthetic history are persisted.
function bucket(env = process.env) {
  const { OTC_ACCESS_KEY_ID: accessKeyId, OTC_SECRET_ACCESS_KEY: secretAccessKey,
    OTC_BUCKET: name, OTC_ENDPOINT: endpoint, OTC_REGION: region } = env;
  if (!accessKeyId || !secretAccessKey || !region || !name || !endpoint) return null;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+$/.test(name) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw Error('Invalid archive configuration');
  }
  url.hostname = name + '.' + url.hostname;
  const client = new AwsClient({ accessKeyId, secretAccessKey, service:'s3', region, retries:0 });
  return async (key, body) => {
    const response = await client.fetch(new URL(key,url), {
      method:'PUT', body, redirect:'error', signal:AbortSignal.timeout(10000),
      headers:{'content-type':'application/gzip'}
    });
    await response.body?.cancel();
    if (!response.ok) throw Error('Upload failed', {cause:response.status});
  };
}

function recorder(feed, put, {now=Date.now, limit=120000, interval=30000, log=console}={}) {
  const stats={written:0,files:0,bytes:0,dropped:0,errors:0,lastWrite:null,lastTick:null,lastPairs:0};
  const last = new Map();
  let active=[], buffered=0, inflight=null, pending=[], stopped=false, retryAfter=0, failures=0;
  let session=randomUUID();
  function reconnect(){session=randomUUID()}
  function tick({pair,time,price}){
    if (!/^[A-Z]{3}\/[A-Z]{3} OTC$/.test(pair) || !Number.isFinite(time) ||
        !Number.isFinite(price) || price<=0 || !feed.connected) return;
    const received=now();
    // Broker timestamps can have a whole-hour offset and fractional milliseconds.
    const ms=time-(feed.poNow(received)-received);
    if (!(ms<=received && ms>=received-5000) || ms<=(last.get(pair)??0)) return;
    if(buffered>=limit){stats.dropped++;return}
    const payout=feed.getPayout(pair);
    active.push([ms,received,pair,price,payout,feed.status(pair,received)==='live',
      time,feed.payoutAge(pair,received),session]);
    last.set(pair,ms);
    buffered++;
    stats.lastTick=received;
  }
  function seal(){
    if(!active.length)return;
    const first=active[0][1], date=new Date(first).toISOString();
    const key='v1/'+date.slice(0,10)+'/'+date.slice(11,13)+'/'+first+'-'+randomUUID()+'.json.gz';
    pending.push({key,rows:active,count:active.length,pairs:new Set(active.map(r=>r[2])).size});
    active=[];
  }
  async function drain(){
    while(pending.length){
      const file=pending[0];
      try {
        if(!file.data){
          const raw=JSON.stringify({version:1,source:'pocket-option-demo',
            columns:['utcMs','receivedMs','pair','price','payoutPct','live','brokerMs','payoutAgeSec','connection'],
            ticks:file.rows});
          file.data=await gzip(raw,{level:6});
          file.rows=null;
        }
        // Retry the same object name and bytes even after a lost response.
        await put(file.key,file.data);
      } catch(err) {
        stats.errors++;
        retryAfter=now()+Math.min(120000,5000*2**Math.min(failures++,5));
        log.error('[OTC] Upload failed. Retrying', Number.isInteger(err.cause)?err.cause:'network or encoding');
        return;
      }
      pending.shift();
      buffered-=file.count;
      failures=0; retryAfter=0;
      stats.written+=file.count;stats.bytes+=file.data.length;stats.files++;
      stats.lastWrite=now();stats.lastPairs=file.pairs;
      if(stats.files<=3 || stats.files%20===0)log.info('[OTC] Saved',JSON.stringify({...stats,buffered}));
    }
  }
  function flush(){
    seal();
    if(inflight)return inflight;
    if(!pending.length || (!stopped && now()<retryAfter))return Promise.resolve();
    inflight=drain().finally(()=>{inflight=null});
    return inflight;
  }
  function status(){return {...stats,buffered,enabled:!stopped}}
  feed.on('price',tick);
  feed.on('connected',reconnect);
  const timer=setInterval(()=>{
    if(!stats.lastTick || now()-stats.lastTick>90000 || buffered>=limit)
      log.warn('[OTC] Check feed or buffer',JSON.stringify(status()));
    void flush();
  },interval);
  timer.unref();
  async function stop(){
    stopped=true;
    clearInterval(timer);
    feed.off('price',tick);
    feed.off('connected',reconnect);
    await flush();
    if(pending.length)await flush();
  }
  return {flush,stop,status};
}

let running;
function start(feed) {
  if (running || !feed.isConfigured() || process.env.OTC_ARCHIVE==='false') return;
  try {
    const put=bucket();
    if (!put) return console.info('[OTC] No archive configured');
    running=recorder(feed,put);
    console.info('[OTC] Recording live OTC feed');
  } catch {
    console.error('[OTC] Invalid storage settings. Archive disabled.');
  }
}
function status(){return running?.status() || {enabled:false}}
function report(){
  const s=status();
  if(!s.enabled)return 'Архив OTC отключён.';
  const iso=ms=>ms?new Date(ms).toISOString().slice(0,19).replace('T',' ')+' UTC':'пока нет';
  return [
    '<b>Архив OTC · с запуска сервера</b>',
    'Последний тик — '+iso(s.lastTick),
    'Последняя запись — '+iso(s.lastWrite),
    'Пар в последнем файле — '+s.lastPairs,
    'Записано тиков — '+s.written.toLocaleString('ru-RU'),
    'Файлов — '+s.files+' · '+(s.bytes/1048576).toFixed(2)+' МБ',
    'В очереди — '+s.buffered,
    'Ошибок записи — '+s.errors+' · потеряно при переполнении — '+s.dropped,
    ...(!s.lastWrite || Date.now()-s.lastWrite>90000?['Нет свежей записи. Проверь поток и хранилище.']:[])
  ].join('\n');
}
module.exports={bucket,recorder,start,status,report,stop:()=>running?.stop()};
