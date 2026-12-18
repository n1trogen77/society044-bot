'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fixture=require('./fixture.cjs');

test('Telegram → registration → terminal → logout',async t=>{
  const f=await fixture();
  t.after(f.close);
  const api=async(path,token,body)=>{
    const res=await fetch(f.url+'/api/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body&&JSON.stringify(body)});
    return {status:res.status,...await res.json()};
  };
  const signal='signal?pair='+encodeURIComponent(f.pair)+'&expiry=';
  await t.test('protected routes reject anonymous requests',async()=>{
    for(const route of ['me',signal+60,'analysis','analysis/history','logout']){
      assert.equal((await api(route,null,['analysis','logout'].includes(route)?{}:null)).status,401);
    }
  });
  const email='local@example.test',password='unit-test-password';
  await f.message(45,'/start');
  await f.message(45,'777777');
  await f.message(47,'/approve 777777');
  assert.equal((await f.sql.query('SELECT * FROM invite_codes')).rows.length,0);
  const inviteCode=await f.approve();
  await t.test('approved banner and private recovery open the registration page',async()=>{
    const banner=f.sent.find(x=>x.chat_id==45 && x.caption?.includes(inviteCode));
    assert.match(banner.photo,/\/tg-approved\.png\?v=[0-9a-f]{10}$/);
    await f.message(45,'/start');
    assert.ok(f.sent.at(-1).text.includes(inviteCode));
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].url,'https://terminal.example.test/#/register');
    const before=f.sent.length;
    await require('../lib/tg-bot').processUpdate({message:{chat:{id:-100,type:'group'},from:{id:45},text:'777777'}});
    assert.equal(f.sent.length,before);
  });
  await t.test('Telegram approval persists through init and retries',async()=>{
    await f.sql.exec(f.schema);
    await f.message(91,'/approve 777777');
    await f.message(91,'/reject 777777');
    assert.equal((await f.sql.query('SELECT * FROM invite_codes')).rows.length,1);
    assert.equal((await f.sql.query('SELECT status FROM partner_requests')).rows[0].status,'approved');
    assert.equal((await f.sql.query('SELECT invite_code FROM partner_requests')).rows[0].invite_code,inviteCode);
  });
  const user=await api('register',null,{email,password,inviteCode:inviteCode.toLowerCase()});
  assert.equal(user.ok,true);
  const token=user.token;
  await t.test('used code leads to sign in without exposing it again',async()=>{
    await f.message(45,'/start');
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].url,'https://terminal.example.test/#/login');
    assert.ok(!JSON.stringify(f.sent.at(-1)).includes(inviteCode));
    assert.equal((await api('me',token)).email,email);
  });
  await t.test('one-use invite, rollback and competing requests',async()=>{
    assert.equal((await api('register',null,{email:'new@example.test',password,inviteCode})).error,'invalid_code');
    const code=await f.approve('888888',46);
    assert.equal((await api('register',null,{email,password,inviteCode:code})).error,'email_taken');
    const attempts=await Promise.all([1,2].map(n=>api('register',null,{email:n+email,password,inviteCode:code})));
    assert.deepEqual(attempts.map(r=>r.status).sort(),[200,400]);
  });
  await t.test('login, persisted session and logout',async()=>{
    assert.equal((await api('login',null,{email,password:'incorrect'})).status,401);
    const login=await api('login',null,{email,password});
    assert.equal((await api('me',login.token)).email,email);
    assert.ok((await api('logout',login.token,{})).ok);
    assert.equal((await api('me',login.token)).status,401);
  });
  await t.test('public payout excludes account data, invalid and stale quotes',async()=>{
    const asset='EURUSD_otc';
    const payout=async()=>(await api('signals')).signals[f.pair].payout;
    f.feed._dispatch('updateClosedDeals',[{asset,profit:1146,percentProfit:84}]);
    assert.equal(await payout(),null);
    f.feed._dispatch('assets',[{asset,payout:84}]);
    f.feed._dispatch('updateClosedDeals',[{asset,profit:42,payout:42}]);
    assert.equal(await payout(),84);
    f.feed._dispatch('updateAssets',{assets:[{asset,profit:84}]});
    assert.equal(await payout(),null);
    for (const invalid of [1146,0.84,-1,0,'84']) {
      f.feed._dispatch('assetsUpdated',[{asset,payout:invalid}]);
      assert.equal(await payout(),null);
    }
    f.feed._dispatch('updateAssets',[{asset,percentProfit:92}]);
    assert.equal(await payout(),92);
    f.feed._payouts.get(f.pair).expiresAt=Date.now()-1;
    assert.equal(await payout(),null);
    assert.deepEqual(f.feed.getAllPayouts(),{});
  });
  await t.test('signal engine, Telegram notification and five durations',async()=>{
    assert.ok((await api('signals')).signals[f.pair].live);
    assert.ok(f.sent.some(m=>m.chat_id==='test-channel'&&m.text.includes(f.pair)));
    for(const seconds of [15,30,60,120,300]){
      const result=await api(signal+seconds,token);
      assert.ok(result.available);
      assert.equal(result.expiry,seconds);
      assert.ok(Number.isFinite(result.rsi));
    }
    assert.equal((await api(signal+'60abc',token)).reason,'bad_expiry');
    f.feed.connected=false;
    assert.equal((await api(signal+60,token)).reason,'offline');
    f.feed.connected=true;
  });
  await t.test('chart → model request → database → account-specific history',async()=>{
    const image='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aYZkAAAAASUVORK5CYII=';
    const result=await api('analysis',token,{image,mediaType:'image/png'});
    assert.equal(result.analysis.direction,'CALL');
    assert.equal(f.requests[0].messages[0].content[0].source.data,image);
    assert.equal((await api('analysis/history',token)).analyses[0].id,result.id);
    const second=await api('register',null,{email:'second@example.test',password,inviteCode:await f.approve('999999',49)});
    assert.equal((await api('analysis/history',second.token)).analyses.length,0);
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal((await api('analysis',token,{image})).status,503);
  });
  await f.sql.query("UPDATE sessions SET expires_at=NOW()-INTERVAL '1 hour'");
  assert.equal((await api('me',token)).status,401);
});
