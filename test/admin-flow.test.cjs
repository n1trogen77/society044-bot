'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixture.cjs');

test('admin-only simulation and diagnostics', async t=>{
  process.env.PO_POSTBACK_SECRET = require('node:crypto').randomBytes(32).toString('hex');
  process.env.PARTNER_LINK = 'https://partner.example.test/';
  const f = await fixture({market:false});
  t.after(f.close);
  const bot = require('../lib/tg-bot');
  for (const text of ['/testflow','/diagnostics','/ticks']) {
    await f.message(85,text);
    for (const chat of [{id:91,type:'group'},{id:85,type:'private'}])
      await bot.processUpdate({message:{chat,from:{id:91},text}});
    assert.equal(f.sent.length,0);
  }
  await f.message(91,'/ticks');
  assert.match(f.sent.at(-1).text,/Архив OTC отключён/);
  await f.message(91,'/diagnostics@ExampleBot');
  const report = f.sent.at(-1).text;
  assert.match(report,/База и таблицы — доступны/);
  assert.match(report,/Ключ постбэков — настроен/);
  assert.ok(!report.includes(process.env.PO_POSTBACK_SECRET));
  console.log('S044_DIAGNOSTICS_OK private admin only');
  await f.message(91,'/testflow');
  assert.match(f.sent.at(-1).text,/Симуляция пройдена/);
  for (const table of ['users','invite_codes','sessions','partner_requests','partner_link_tags','partner_credits','email_codes'])
    assert.equal((await f.sql.query('SELECT * FROM '+table)).rows.length,0);
  console.log('S044_ADMIN_FLOW_OK simulated Telegram, UID, $5 pending, $10 pending, admin approval, single invite, email, login, me, isolated DB');
});
