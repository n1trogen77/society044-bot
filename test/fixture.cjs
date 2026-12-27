'use strict';
const { PGlite } = require('@electric-sql/pglite');
const { EventEmitter, once } = require('node:events');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

// Only run in a separate test process. No polling, production DB, feed or network services.
module.exports = async function fixture({market = true} = {}) {
  Object.assign(process.env,{
    TELEGRAM_BOT_TOKEN:'test-only', TELEGRAM_CHAT_ID:'test-channel', TG_ADMIN_IDS:'91',
    ADMIN_KEY:'test-admin-key-0123456789abcdef', TERMINAL_URL:'https://terminal.example.test',
    ANTHROPIC_API_KEY:'test-only', PO_FEED_SSID:'fixture', SIGNAL_NOTIFY_THRESHOLD:'50',
    SIGNAL_INTERVAL_MS:'500', DATABASE_URL:'postgres://localhost:1/test'
  });
  const sql=new PGlite();
  await sql.waitReady;
  const db=require('../lib/db');
  const schema=fs.readFileSync(path.join(__dirname,'../db/init.sql'),'utf8');
  await sql.exec(schema);
  // Serialize access to the single embedded PostgreSQL connection.
  let pending=Promise.resolve();
  db.pool.connect=async()=>{
    const wait=pending;
    let release;
    pending=new Promise(resolve=>{release=resolve;});
    await wait;
    return {query:(q,p)=>sql.query(q,p),release};
  };
  db.pool.query=async(q,p)=>{
    const client=await db.pool.connect();
    try{return await client.query(q,p);}finally{client.release();}
  };
  const sent=[],requests=[],mockAI={expiry:'30 сек'};
  const telegram={failPhotos:false,methods:[]};
  const mails=[],mail={fail:false};
  const request=https.request;
  https.request=(opts,respond)=>{
    const req=new EventEmitter();
    let data='';
    req.write=chunk=>{data+=chunk;};
    req.setTimeout=()=>{};
    req.end=()=>{
      const body=JSON.parse(data);
      const res=new EventEmitter();
      res.statusCode=200;
      respond(res);
      let result;
      if(opts.hostname==='api.resend.com'||opts.hostname==='api.brevo.com'){
        mails.push({host:opts.hostname,auth:opts.headers&&(opts.headers.Authorization||opts.headers['api-key']),...body});
        res.statusCode=mail.fail?500:200;
        result=mail.fail?{message:'test mail failure'}:{id:'mail-test'};
      }else if(opts.hostname==='api.telegram.org'){
        sent.push(body);
        telegram.methods.push(opts.path.split('/').pop());
        result=body.photo && telegram.failPhotos ? {ok:false,description:'Test photo failure'} : {ok:true};
      }else{
        assert.equal(opts.hostname,'api.anthropic.com');
        assert.equal(opts.path,'/v1/messages');
        requests.push(body);
        const analysis={...mockAI,pair:'EUR/USD',timeframe:'M1',direction:'CALL',confidence:79,indicators:{rsi:56},reasoning:'Тестовый разбор.'};
        result={content:[{text:JSON.stringify(analysis)}],usage:{input_tokens:1,output_tokens:2}};
      }
      res.emit('data',Buffer.from(JSON.stringify(result)));
      res.emit('end');
    };
    return req;
  };
  const {server}=require('../server');
  const feed=require('../lib/po-feed'),signals=require('../lib/signals');
  const bot=require('../lib/tg-bot');
  const message=(id,text)=>bot.processUpdate({message:{chat:{id,type:'private'},from:{id,username:'test'+id},text}});
  const pair='EUR/USD OTC';
  const base=Date.now();
  let pulse;
  feed.start=()=>{
    feed.connected=true;
    const points=Array.from({length:1000},(_,i)=>[base-(1000-i)*5000,1.08+i*0.00005+Math.sin(i)*0.0006,0]);
    feed._emit('history',{pair,closes:points.filter((_,i)=>i%12===11).map(p=>p[1]),lastBucket:base/60000-1,source:'test'});
    feed._emit('historyPoints',{pair,points});
    const refresh=()=>feed._dispatch('updateStream',[['EURUSD_otc',Date.now(),1.13]]);
    refresh();
    pulse=setInterval(refresh,500);
  };
  if (market) {
    require('../lib/analyzer').init();
    signals.start();
  }
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port;
  const close=async()=>{
    clearInterval(pulse);
    if (market) signals.stop();
    https.request=request;
    server.closeAllConnections();
    server.close();
    await sql.close();
  };
  return {url,close,feed,pair,mockAI,requests,sent,sql,schema,message,telegram,mails,mail,async approve(uid='77777700',id=45){
    await message(id,uid);
    await message(91,'/approve '+uid);
    const msg=sent.findLast(x=>x.chat_id==id && (x.caption||x.text||'').includes('S044-'));
    assert.equal(msg.reply_markup.inline_keyboard[0][0].url,'https://terminal.example.test/#/register');
    return (msg.caption||msg.text).match(/S044-[A-Z2-9]{4}-[A-Z2-9]{4}/)[0];
  }};
};
