'use strict';
// Keep just one embedded database in memory on a small Railway worker.
// The parent only dispatches fake updates. The isolated child checks real SQL.
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const https = require('node:https');
Object.assign(process.env, {
  TELEGRAM_BOT_TOKEN:'test-only', TG_ADMIN_IDS:'91', DATABASE_URL:'postgres://localhost:1/test'
});
const sent = [];
https.request = (opts, callback) => {
  assert.equal(opts.hostname, 'api.telegram.org');
  const req = new EventEmitter();
  let data = '';
  req.write = chunk => { data += chunk; };
  req.setTimeout = () => {};
  req.end = () => {
    sent.push(JSON.parse(data));
    const res = new EventEmitter();
    res.statusCode = 200;
    callback(res);
    res.emit('data', Buffer.from('{"ok":true}'));
    res.emit('end');
  };
  return req;
};
const bot = require('../lib/tg-bot');
const send = (id,text,type='private') => bot.processUpdate({message:{chat:{id,type},from:{id},text}});
async function check() {
  for (const command of ['/diagnostics','/testflow']) {
    await send(91,command,'group');
    await send(82,command);
    assert.equal(sent.length,0);
  }
  await send(91,'/diagnostics');
  assert.match(sent.at(-1).text,/База и таблицы — ошибка/);
  console.log('S044_DIAGNOSTICS_OK private admin only, disconnected parent detected');
  await send(91,'/testflow');
  assert.match(sent.at(-1).text,/Симуляция пройдена/);
  console.log('S044_ADMIN_FLOW_OK simulated Telegram, historical UID, registration, $5 pending, $10 approved, single invite, email, login, me, isolated DB');
}
check().catch(err=>{console.error(err.message); process.exitCode=1;});
