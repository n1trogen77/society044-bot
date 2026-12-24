'use strict';
const assert = require('node:assert/strict');
const {randomBytes} = require('node:crypto');
const fixture = require('./fixture.cjs');
const said=m=>m?.text??m?.caption??m?.media?.caption??'';

async function run() {
  console.log('STEP база');
  const key = randomBytes(32).toString('hex');
  Object.assign(process.env, {
    PO_POSTBACK_SECRET:key, MIN_DEPOSIT:'10', RESEND_API_KEY:'fake',
    MAIL_FROM:'noreply@example.test', PARTNER_LINK:'https://partner.example.test/register',
    PARTNER_LINK_RU:'', PUBLIC_URL:'https://terminal.example.test'
  });
  const f = await fixture({market:false});
  try {
    const bot = require('../lib/tg-bot');
    await f.message(91,'/diagnostics');
    assert.match(said(f.sent.at(-1)),/База и таблицы — доступны/);
    assert.match(said(f.sent.at(-1)),/Ключ постбэков — настроен/);
    const uid = '123456789', id = 61;
    console.log('STEP ссылка');
    await f.message(id,'/start');
    assert.doesNotMatch(f.sent.at(-1).caption,/депозит|UID|\$/,'conditions are revealed step by step');
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].text,'Получить доступ');
    const data = f.sent.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
    assert.equal(data,'join_team');
    await bot.processUpdate({callback_query:{id:'test',data,from:{id},message:{chat:{id,type:'private'}}}});
    assert.match(f.sent.at(-1).caption,/123456789/);
    assert.match(f.sent.at(-1).caption,/депозит|Пополни счёт/);
    const url = new URL(f.sent.at(-1).reply_markup.inline_keyboard[0][0].url);
    const tag = url.searchParams.get('sub_id1');
    assert.match(tag,/^[a-f0-9]{32}$/);
    console.log('STEP заявка');
    const before = f.sent.length;
    await f.message(id,uid);
    assert.equal(f.sent.length,before+2);
    assert.equal(f.sent.at(-1).chat_id,id);
    assert.doesNotMatch(said(f.sent.at(-1)),/Pocket Partners|постбэк|метк/i);
    const refresh = f.sent.at(-1).reply_markup.inline_keyboard[0][0];
    assert.equal(refresh.text,'Обновить статус');
    assert.match(said(f.sent.at(-1)),/Заявка на проверке/);
    await f.sql.query('INSERT INTO partner_legacy_referrals (po_uid) VALUES ($1)',[uid]);
    await f.message(id,'/start');
    assert.match(said(f.sent.at(-1)),/Заявка на проверке/);
    assert.doesNotMatch(said(f.sent.at(-1)),/Pocket Partners|подтвердил регистрацию|S044-/);
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,0);
    await f.sql.query('DELETE FROM partner_legacy_referrals WHERE po_uid=$1',[uid]);
    console.log('STEP партнёрская регистрация');
    const registration=new URLSearchParams({event:'registration',uid,tag,key});
    assert.equal((await fetch(f.url+'/api/partner/credit?'+registration)).status,200);
    await bot.processUpdate({callback_query:{id:'refresh',data:refresh.callback_data,from:{id},message:{chat:{id,type:'private'}}}});
    assert.match(said(f.sent.at(-1)),/Заявка на проверке/);
    assert.equal(f.sent.at(-1).reply_markup.inline_keyboard[0][0].text,'Обновить статус');
    const card = f.sent[before];
    assert.equal(String(card.chat_id),'91');
    assert.ok(card.text.includes(uid));
    const tap = (data,actor=91)=>bot.processUpdate({callback_query:{id:'check',from:{id:actor},data,
      message:{...card,message_id:7,chat:{id:91,type:'private'}}}});
    const approve = card.reply_markup.inline_keyboard[0][0].callback_data;
    await tap(approve,id);
    const status = async () => (await f.sql.query('SELECT status FROM partner_requests WHERE po_uid=$1',[uid])).rows[0].status;
    assert.equal(await status(),'pending');
    const credit = async (usd,event,marker=tag) => {
      const q = new URLSearchParams({event,uid,tag:marker,usd,key});
      const r = await fetch(f.url+'/api/partner/credit?'+q);
      assert.equal(r.status,200);
    };
    console.log('STEP проверка порога');
    await credit('10','first',randomBytes(16).toString('hex'));
    await credit('5','first');
    assert.equal(await status(),'pending');
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,0);
    console.log('STEP зачисление 10 $');
    await credit('10.00','repeat');
    await credit('10.00','repeat');
    await f.message(id,'/start');
    assert.equal(await status(),'pending');
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,0);
    console.log('STEP ручное одобрение');
    await tap(card.reply_markup.inline_keyboard[1][0].callback_data);
    assert.match(said(f.sent.at(-1)),/10\.00 \$/);
    await tap(approve);
    await tap(approve);
    assert.equal(await status(),'approved');
    const invites = f.sent.filter(x=>x.chat_id==id && /S044-/.test(x.caption||x.text));
    assert.equal(invites.length,1);
    const inviteCode = (invites[0].caption||invites[0].text).match(/S044-[A-Z2-9]{4}-[A-Z2-9]{4}/)[0];
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,1);
    console.log('STEP регистрация');
    const email = 'flow@example.test', password = randomBytes(18).toString('hex');
    async function api(route,body,token) {
      const r = await fetch(f.url+'/api/'+route,{
        method:body?'POST':'GET',body:body && JSON.stringify(body),
        headers:{'Content-Type':'application/json',...(token?{Authorization:'Bearer '+token}:{})}
      });
      assert.ok(r.ok);
      return r.json();
    }
    assert.ok((await api('register',{email,password,inviteCode})).verify);
    console.log('STEP подтверждение почты');
    const code = f.mails.at(-1).subject.match(/^\d{6}/)[0];
    assert.ok((await api('register/confirm',{email,code})).token);
    assert.ok((await f.sql.query('SELECT used_by FROM invite_codes')).rows[0].used_by);
    console.log('STEP вход');
    const {token} = await api('login',{email,password});
    assert.ok(token);
    assert.equal((await api('me',null,token)).email,email);
    console.log('STEP старая регистрация без метки');
    const old='00123456';
    await f.sql.query('INSERT INTO partner_legacy_referrals (po_uid) VALUES ($1)',[old]);
    await f.message(77,old);
    await f.message(91,'/pending');
    assert.match(f.sent.at(-1).reply_markup.inline_keyboard[0][0].text,/00123456.*77.*Проверь владельца/);
    await f.message(91,'/bindlegacy '+old+' 77');
    const untagged=async usd=>{
      const q=new URLSearchParams({uid:old,key,usd,event:'first',tag:''});
      assert.equal((await fetch(f.url+'/api/partner/credit?'+q)).status,200);
    };
    await untagged('5');
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,1);
    await untagged('10');
    await untagged('10');
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,1);
    await f.message(91,'/approve '+old);
    assert.equal((await f.sql.query('SELECT code FROM invite_codes')).rows.length,2);
    assert.equal(f.sent.filter(m=>m.chat_id==77 && /S044-/.test(m.caption||m.text)).length,1);
  } finally { await f.close(); }
  console.log('S044_FLOW_OK');
}
run().catch(e=>{ console.error(e.name,e.stack?.split('\n').find(l=>l.includes('access-flow.cjs'))); process.exitCode=1; });
