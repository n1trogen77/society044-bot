'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fixture=require('./fixture.cjs');
const said=m=>m?.text??m?.caption??m?.media?.caption??'';

test('Telegram → registration → terminal → logout',async t=>{
  const f=await fixture();
  t.after(f.close);
  const api=async(path,token,body)=>{
    const res=await fetch(f.url+'/api/'+path,{method:body?'POST':'GET',headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})},body:body&&JSON.stringify(body)});
    return {status:res.status,...await res.json()};
  };
  const signal='signal?pair='+encodeURIComponent(f.pair)+'&expiry=';
  await t.test('protected routes reject anonymous requests',async()=>{
    for(const route of ['me','signals',signal+60,'scanner?expiry=15','analysis','analysis/history','logout']){
      assert.equal((await api(route,null,['analysis','logout'].includes(route)?{}:null)).status,401);
    }
  });
  const email='local@example.test',password='unit-test-password';
  const bot=require('../lib/tg-bot');
  const previewClick=(page,data,id=91,photo=true)=>bot.processUpdate({callback_query:{
    id:'preview-click',data,from:{id},message:{chat:{id,type:'private'},message_id:520,
      reply_markup:page.reply_markup,photo:photo?[{file_id:'test'}]:undefined}
  }});
  await t.test('preview requires an admin in a private chat, including direct links and callbacks',async()=>{
    for (const command of ['/preview','/start preview','/preview@Society044_bot']) {
      await f.message(45,command);
      assert.match(said(f.sent.at(-1)),/только администратору/);
    }
    await f.message(45,'/help');
    assert.doesNotMatch(said(f.sent.at(-1)),/preview/);
    await f.message(91,'/help');
    assert.match(said(f.sent.at(-1)),/\/preview/);
    const before=f.sent.length;
    await bot.processUpdate({message:{chat:{type:'group',id:-99},from:{id:91},text:'/preview'}});
    assert.equal(f.sent.length,before);
    await f.message(91,'/start preview');
    const page=f.sent.at(-1);
    assert.match(page.caption,/1 из 6/);
    await previewClick(page,'preview:1',45);
    assert.equal(f.telegram.methods.at(-1),'answerCallbackQuery');
    assert.match(said(f.sent.at(-1)),/Только для администраторов/);
    await previewClick(page,'preview:5');
    assert.match(said(f.sent.at(-1)),/заново/);
  });
  await t.test('six preview pages reuse one message and never issue a real invite or open links',async()=>{
    await f.message(91,'/preview');
    let page=f.sent.at(-1);
    const expected=[/Привет/,/Как получить/,/Заявка на проверке/,/Не получилось подтвердить доступ/,/S044-XXXX-XXXX/,/С возвращением/];
    for(let i=0;i<6;i++){
      const caption=page.media?.caption||page.caption;
      assert.ok(caption.includes((i+1)+' из 6'));
      assert.match(caption,expected[i]);
      assert.doesNotMatch(caption,/Pocket Partners|подтвердил регистрацию|персональн|постбэк/i);
      assert.ok(caption.length<=1024);
      const buttons=page.reply_markup.inline_keyboard.flat();
      assert.ok(buttons.every(b=>!b.url && b.callback_data.startsWith('preview:')));
      assert.equal(buttons.some(b=>b.text==='Назад'),i>0);
      assert.equal(buttons.some(b=>b.text==='Далее'),i<5);
      if(i===5) break;
      await previewClick(page,buttons.find(b=>b.text==='Далее').callback_data);
      page=f.sent.at(-1);
      assert.equal(f.telegram.methods.at(-1),'editMessageMedia');
      assert.equal(page.message_id,520);
      assert.equal(page.chat_id,91);
    }
    await previewClick(page,'preview:sample');
    assert.equal(f.telegram.methods.at(-1),'answerCallbackQuery');
    await previewClick(page,'preview:4');
    assert.match(f.sent.at(-1).media.caption,/5 из 6/);
    await previewClick(f.sent.at(-1),'preview:close');
    assert.equal(f.telegram.methods.at(-1),'editMessageCaption');
    assert.deepEqual(f.sent.at(-1).reply_markup.inline_keyboard,[]);
    for(const table of ['partner_requests','invite_codes','users','sessions']){
      assert.equal((await f.sql.query('SELECT * FROM '+table)).rows.length,0);
    }
  });
  await t.test('preview navigation works when Telegram falls back to text',async()=>{
    f.telegram.failPhotos=true;
    try { await f.message(91,'/preview'); } finally { f.telegram.failPhotos=false; }
    await previewClick(f.sent.at(-1),'preview:1',91,false);
    assert.equal(f.telegram.methods.at(-1),'editMessageText');
    assert.match(said(f.sent.at(-1)),/2 из 6/);
    await previewClick(f.sent.at(-1),'preview:close',91,false);
    assert.deepEqual(f.sent.at(-1).reply_markup.inline_keyboard,[]);
  });
  const join=()=>bot.processUpdate({callback_query:{
    id:'test-callback',data:'join_team',from:{id:45},message:{chat:{id:45,type:'private'}}
  }});
  await t.test('welcome, login, localized access links and a single set of instructions',async()=>{
    process.env.PARTNER_LINK='https://partner.example.test/world';
    process.env.PARTNER_LINK_RU='https://partner.example.test/ru';
    process.env.MIN_DEPOSIT='35';
    await bot.processUpdate({message:{chat:{id:45,type:'private'},from:{id:45,first_name:'A & <B>'},text:'/start'}});
    const welcome=f.sent.at(-1);
    assert.match(welcome.photo,/tg-welcome\.jpg\?v=[0-9a-f]{10}$/);
    assert.match(welcome.caption,/A &amp; &lt;B&gt;/);
    assert.ok(!welcome.caption.includes('$'),'no conditions on the first screen');
    assert.equal(welcome.reply_markup.inline_keyboard[0][0].callback_data,'join_team');
    assert.equal(welcome.reply_markup.inline_keyboard[1][0].url,'https://terminal.example.test/#/login');
    const before=f.sent.length;
    await join();
    assert.equal(f.sent.length,before+2);
    assert.equal(f.sent.at(-2).callback_query_id,'test-callback');
    const instructions=f.sent.at(-1);
    assert.match(instructions.photo,/tg-access\.jpg\?v=[0-9a-f]{10}$/);
    assert.match(instructions.caption,/номер счёта/);
    assert.ok(instructions.caption.includes('35 $'));
    assert.deepEqual(instructions.reply_markup.inline_keyboard.flat().map(b=>b.url),
      [process.env.PARTNER_LINK_RU,process.env.PARTNER_LINK]);
  });
  await t.test('text fallback keeps the button and preserves the single-link setup',async()=>{
    delete process.env.PARTNER_LINK_RU;
    f.telegram.failPhotos=true;
    try { await join(); } finally { f.telegram.failPhotos=false; }
    assert.equal(said(f.sent.at(-1)),f.sent.at(-2).caption);
    assert.deepEqual(f.sent.at(-1).reply_markup.inline_keyboard.flat().map(b=>b.url),[process.env.PARTNER_LINK]);
  });
  await f.message(45,'77777700');
  await t.test('checking the status does not resubmit a pending request',async()=>{
    const before=f.sent.length;
    await f.message(45,'/start');
    assert.equal(f.sent.length,before+1);
    assert.match(said(f.sent.at(-1)),/Заявка на проверке/);
    assert.equal((await f.sql.query('SELECT attempts_today FROM partner_requests')).rows[0].attempts_today,1);
  });
  await f.message(47,'/approve 77777700');
  assert.equal((await f.sql.query('SELECT * FROM invite_codes')).rows.length,0);
  const inviteCode=await f.approve();
  await t.test('approved banner and private recovery open the registration page',async()=>{
    const banner=f.sent.find(x=>x.chat_id==45 && x.caption?.includes(inviteCode));
    assert.match(banner.photo,/\/tg-approved\.jpg\?v=[0-9a-f]{10}$/);
    await f.message(45,'/start');
    assert.ok(f.sent.at(-1).caption.includes(inviteCode));
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].url,'https://terminal.example.test/#/register');
    const before=f.sent.length;
    await require('../lib/tg-bot').processUpdate({message:{chat:{id:-100,type:'group'},from:{id:45},text:'77777700'}});
    assert.equal(f.sent.length,before);
  });
  await t.test('Telegram approval persists through init and retries',async()=>{
    await f.sql.exec(f.schema);
    await f.message(91,'/approve 77777700');
    await f.message(91,'/reject 77777700');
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
  await t.test('rejection reason is safe in Telegram HTML and resubmission still works',async()=>{
    await f.message(48,'12345600');
    await f.message(91,'/reject 12345600 A < B & C');
    assert.equal(f.sent.at(-1).chat_id,'48');
    assert.match(said(f.sent.at(-1)),/A &lt; B &amp; C/);
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data,'join_team');
    await f.message(48,'12345600');
    assert.equal((await f.sql.query("SELECT status FROM partner_requests WHERE tg_user_id='48'")).rows[0].status,'pending');
    for (const msg of f.sent.filter(x=>x.photo)) assert.ok(msg.caption.length<=1024);
  });
  await t.test('one-use invite, rollback and competing requests',async()=>{
    assert.equal((await api('register',null,{email:'new@example.test',password,inviteCode})).error,'invalid_code');
    const code=await f.approve('88888800',46);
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
  // A closure can coincide with the engine's 500 ms refresh. Wait for the
  // next live snapshot after reopening before checking payout metadata.
  async function waitForReopen(){
    for(let i=0;i<15;i++){
      if((await api('signals',token)).signals[f.pair].live)return;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.fail('Reopened pair did not become live');
  }
  await t.test('member payout excludes account data, invalid and stale quotes',async()=>{
    const asset='EURUSD_otc';
    const payout=async()=>(await api('signals',token)).signals[f.pair].payout;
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
    await waitForReopen();
    assert.equal(await payout(),92);
    f.feed._payouts.get(f.pair).expiresAt=Date.now()-1;
    assert.equal(await payout(),null);
    assert.deepEqual(f.feed.getAllPayouts(),{});
  });
  await t.test('binary asset metadata, explicit closure and reopening',async()=>{
    const row=[10,'#EURUSD_otc','EUR/USD OTC','currency',1,87,null,null,null,true,0,null,null,null,true,[]];
    const read=async()=> (await api('signals',token)).signals[f.pair];
    f.feed._handleText('451-["updateAssets",{"_placeholder":true,"num":0}]');
    f.feed._handleBinary(Buffer.from(JSON.stringify([row])));
    await waitForReopen();
    assert.equal((await read()).payout,87);
    for (const bad of [row.slice(0,6),row.with(5,1146),row.with(14,'unknown')]) {
      f.feed._dispatch('updateAssets',[bad]);
      assert.equal((await read()).payout,null);
    }
    f.feed._dispatch('updateAssets',[row.with(14,false)]);
    const closed=await read();
    assert.equal(closed.live,false);
    assert.equal(closed.payout,null);
    assert.equal((await api(signal+60,token)).reason,'market_closed');
    f.feed._dispatch('assetsUpdated',[row.with(5,88)]);
    await waitForReopen();
    assert.equal((await read()).payout,88);
  });
  await t.test('signal engine, Telegram notification and four durations',async()=>{
    assert.ok((await api('signals',token)).signals[f.pair].live);
    assert.equal((await api('scanner?expiry=60&threshold=20',token)).status,400);
    const scan=await api('scanner?expiry=60&market=otc',token);
    assert.equal(scan.checked,1);
    assert.equal(scan.best,(await api(signal+60,token)).pct);
    assert.equal(scan.threshold,85);
    assert.equal((await api('scanner?expiry=60&market=regular',token)).checked,0);
    const notice=f.sent.find(m=>m.chat_id==='test-channel'&&m.text.includes(f.pair));
    assert.match(notice.text,/ВВЕРХ|ВНИЗ/);
    assert.doesNotMatch(notice.text,/%|LONG|SHORT/);
    for(const seconds of [5,15,29]){
      assert.equal((await api(signal+seconds,token)).reason,'bad_expiry');
      assert.equal((await api('scanner?expiry='+seconds,token)).status,400);
    }
    for(const seconds of [30,60,120,300]){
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
    assert.equal(result.analysis.expiry,'30 сек');
    f.mockAI.expiry='15 сек';
    const short=await api('analysis',token,{image,mediaType:'image/png'});
    assert.equal(short.analysis.direction,'NEUTRAL');
    assert.equal(short.analysis.expiry,undefined);
    f.mockAI.expiry='30 сек';
    assert.equal(f.requests[0].messages[0].content[0].source.data,image);
    assert.equal((await api('analysis/history',token)).analyses[0].id,short.id);
    const second=await api('register',null,{email:'second@example.test',password,inviteCode:await f.approve('99999900',49)});
    assert.equal((await api('analysis/history',second.token)).analyses.length,0);
    delete process.env.ANTHROPIC_API_KEY;
    assert.equal((await api('analysis',token,{image})).status,503);
  });
  await f.sql.query("UPDATE sessions SET expires_at=NOW()-INTERVAL '1 hour'");
  assert.equal((await api('me',token)).status,401);
});
