'use strict';
const {execFile} = require('node:child_process');
const path = require('node:path');
const partner = require('./partner-postback');
const {getOne} = require('./db');

async function diagnostics(minimum) {
  let database = false;
  try {
    database = !!await getOne(`SELECT
      (SELECT po_uid FROM partner_requests LIMIT 0),
      (SELECT tag FROM partner_link_tags LIMIT 0),
      (SELECT po_uid FROM partner_registrations LIMIT 0),
      (SELECT po_uid FROM partner_access_credits LIMIT 0),
      (SELECT largest_usd_cents FROM partner_credits LIMIT 0),
      (SELECT code FROM invite_codes LIMIT 0)`);
  } catch {}
  const links = [process.env.PARTNER_LINK, process.env.PARTNER_LINK_RU].filter(Boolean);
  const valid = links.length && links.every(link => {
    try {
      const u = new URL(link);
      return u.protocol === 'https:' && !u.searchParams.has('sub_id1');
    } catch { return false; }
  });
  return [
    '<b>Диагностика доступа</b>',
    'База и таблицы — ' + (database ? 'доступны' : 'ошибка'),
    'Партнёрские ссылки — ' + (valid ? 'формат верный' : 'проверь настройки'),
    'Ключ постбэков — ' + (partner.enabled() ? 'настроен' : 'отключён'),
    'Выдача инвайта — только после ручного одобрения',
    'Минимальное зачисление — ' + minimum + ' $',
    'Почта — ' + (require('./mailer').enabled() ? 'настроена' : 'отключена'),
    'Доставка событий Pocket Partners проверяется отдельно в журнале.'
  ].join('\n');
}

let running;
function testflow() {
  if (running) return running;
  // Never pass real service credentials, a database URL or NODE_OPTIONS to the child.
  const env = {};
  for (const k of ['SystemRoot','PATH','TEMP','TMP']) {
    if (process.env[k]) env[k] = process.env[k];
  }
  running = new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname,'../test/access-flow.cjs')], {
      env, timeout: 60000, killSignal: 'SIGKILL', windowsHide:true, cwd:__dirname
    }, (err, output) => {
      if (err || !output.includes('S044_FLOW_OK')) {
        resolve('Проверка не пройдена. Этап — ' + (output.match(/STEP ([а-яёА-ЯЁ0-9 $]+)/g)?.at(-1)?.slice(5) || 'запуск'));
        return;
      }
      resolve(['<b>Симуляция пройдена</b>', 'Персональная ссылка и UID приняты.',
        '5 $ и чужая метка не дали доступа.',
        'После 10 $ заявки остались на проверке. Только администратор выдал по одному коду. Дубли проигнорированы.',
        'Регистрация, подтверждение почты и вход проверены.',
        'Telegram, почта и зачисления имитированы. Тестовая база удалена.'].join('\n'));
    });
  }).finally(() => { running = undefined; });
  return running;
}
module.exports = { diagnostics, testflow };
