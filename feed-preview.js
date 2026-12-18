'use strict';
// Dedicated read-only Railway entry point. No user DB, trading routes or bot.
const http=require('node:http');
const feed=require('./lib/po-feed');
const signals=require('./lib/signals');
const analyzer=require('./lib/analyzer');
if (!feed.isConfigured() || process.env.TELEGRAM_BOT_TOKEN) throw Error('Expected isolated PO feed');
const source=new Map();
feed.on('disconnected',()=>source.clear());
const parse=feed._handlePayouts.bind(feed);
feed._handlePayouts=(data,receivedAt=Date.now())=>{
  if(!feed.connected)return parse(data,receivedAt);
  const rows=Array.isArray(data)?data:data?.assets??data?.data;
  if(Array.isArray(rows)) for(const row of rows){
    if(!row)continue;
    const tuple=Array.isArray(row);
    const name=tuple?row[1]:row.symbol??row.asset;
    const rate=tuple?row[5]:row.payout??row.percentProfit;
    const open=tuple?row[14]:row.tradable??row.isOpen;
    if(typeof name!=='string'||!/^#?[A-Z]{6}(_otc)?$/i.test(name))continue;
    source.set(name.replace(/^#/,'').toUpperCase(),{
      rate:Number.isInteger(rate)&&rate>=0&&rate<=100?rate:null,
      open:[true,false,1,0].includes(open)?!!open:null,time:receivedAt
    });
  }
  parse(data,receivedAt);
};
function snapshot(){
  const now=Date.now(),state=signals.getState(),rows=[];
  for(const [pair,s] of Object.entries(state)){
    const row=source.get(pair.replace('/','').replace(' ','_'));
    const fresh=row && now-row.time<180000;
    rows.push({pair,status:s.status,live:s.live,payout:s.payout,
      broker:fresh?row.rate:null,open:fresh?row.open:null,age:row?Math.floor((now-row.time)/1000):null,
      lastRate:row?.open===true?row.rate:null});
  }
  const extra=[];
  for(const [name,r] of source){
    const pair=name.slice(0,3)+'/'+name.slice(3,6)+(name.endsWith('_OTC')?' OTC':'');
    if(now-r.time<180000 && !Object.hasOwn(state,pair))extra.push({pair,open:r.open,broker:r.rate});
  }
  return {time:new Date(now),feed:feed.diagnostics(),rows,extra};
}
const page=`<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SOCIETY 044 · Котировки</title>
<style>body{background:#0b0b0c;color:#eee;font:15px system-ui;margin:32px auto;max-width:820px;padding:0 15px}h1{font-size:23px;letter-spacing:-.7px}small,p,th{color:#aaa}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;border-bottom:1px solid #29292c;padding:12px 2px}th:first-child,td:first-child{text-align:left}th{font-size:12px;font-weight:500}input{background:#171719;color:inherit;padding:12px;border:1px solid #333;border-radius:8px;width:100%;box-sizing:border-box;font:inherit}@media(max-width:500px){body{font-size:13px}}</style>
<small>SOCIETY 044 · ТЕСТ</small><h1>Котировки Pocket Option</h1><p id="info">Подключение…</p><input placeholder="Поиск валютной пары" type="search" aria-label="Поиск валютной пары">
<table><thead><tr><th>Пара</th><th>PO</th><th>Терминал</th><th>Состояние</th></tr></thead><tbody></tbody></table>
<p>PO — последний пакет демопотока. После 60 с звёздочка означает последнее известное значение. После 180 с без обновления выплата скрывается.</p>
<details><summary>Активы за пределами списка терминала</summary><p id="other"></p></details>
<script>
const info=document.querySelector('#info'),body=document.querySelector('tbody'),q=document.querySelector('input');
let rows=[];
function render(){
body.replaceChildren();
const fmt=v=>v==null?'—':v+'%';
for(const r of rows.filter(r=>r.pair.replace('/','').includes(q.value.toUpperCase().replace('/','')))){
const tr=body.insertRow();
const quote=r.open===false?'Закрыта':fmt(r.broker)+(r.age>=60&&r.broker!=null?'*':'');
const state=r.live?(r.open===true?'Доступна':'Нет данных'):r.status.startsWith('warming')?'Прогрев':r.status==='offline'?'Нет связи':r.status==='closed (price frozen)'?'Нет движения':r.status==='closed (no ticks)'?'Нет цены':'Закрыта';
for(const val of [r.pair,quote,fmt(r.payout)+(r.age>=60&&r.payout!=null?"*":""),state])tr.insertCell().textContent=val;
}}
q.oninput=render;
async function update(){try{
const d=await (await fetch('/api/market',{signal:AbortSignal.timeout(6000)})).json();
rows=d.rows.sort((a,b)=>b.live-a.live||b.payout-a.payout||a.pair.localeCompare(b.pair));
info.textContent=(d.feed.connected?'Подтверждено '+rows.filter(r=>r.live&&r.open===true).length+' из '+rows.length:'Нет соединения')+' · '+d.time.slice(11,19)+' UTC · '+(d.feed.assetsAgeMs==null?'Ожидание данных':'Пакет PO получен '+Math.floor(d.feed.assetsAgeMs/1000)+' с назад');
document.querySelector('#other').textContent='Открыты по последнему пакету — '+d.extra.filter(r=>r.open).map(r=>r.pair).join(', ');
}catch{rows=[];info.textContent='Нет связи с сервером';document.querySelector('#other').textContent=''}render();setTimeout(update,4000)}update();
</script></html>`;
analyzer.init();
signals.start();
http.createServer((req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Robots-Tag','noindex');
  if(req.url==='/api/market')return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(snapshot()));
  if(req.url==='/')return res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end(page);
  res.writeHead(404).end();
}).listen(process.env.PORT||8080,'0.0.0.0');
