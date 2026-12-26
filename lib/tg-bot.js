/**
 * Society 044 — Telegram Bot для верификации партнёров Pocket Option.
 *
 *   /start → условия доступа, статус заявки или вход в терминал
 *   «Получить доступ» → инструкция и персональные партнёрские ссылки
 *   Пользователь отправляет PO UID (число)  →  заявка сохраняется
 *   Администратор сверяет UID, владельца и зачисление, затем принимает решение.
 *   При одобрении бот генерирует invite-код S044-XXXX-XXXX и отправляет юзеру.
 *
 * Env vars:
 *   TELEGRAM_BOT_TOKEN   — токен от @BotFather
 *   TG_ADMIN_IDS         — через запятую Telegram user IDs админов
 *   PARTNER_LINK         — реферальная ссылка PO (по умолчанию https://po.trade)
 *   PARTNER_LINK_RU      — ссылка для жителей России (опционально)
 *   MIN_DEPOSIT          — мин. депозит в $ (по умолчанию 10)
 *   TG_BOT_USERNAME      — username бота без @ (для ссылок на фронте)
 */

const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pool, query, getOne, getAll } = require('./db');
const codes = require('./codes');
const partner = require('./partner-postback');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const _bannerTokens = {};

/**
 * Build a cache-busted banner URL. Telegram caches sendPhoto by URL, so when a
 * banner file changes we must change the URL — otherwise users keep seeing the
 * old cached image. We append a short content hash so the URL updates automatically
 * whenever the PNG content changes (no manual version bumping).
 */
function bannerUrl(imageName) {
  if (!_bannerTokens[imageName]) {
    let token;
    try {
      const buf = fs.readFileSync(path.join(PUBLIC_DIR, imageName));
      token = crypto.createHash('md5').update(buf).digest('hex').slice(0, 10);
    } catch {
      token = Date.now().toString(36);
    }
    _bannerTokens[imageName] = token;
  }
  return `${BASE_URL()}/${imageName}?v=${_bannerTokens[imageName]}`;
}

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
function terminalUrl(page) {
  const url = new URL(process.env.TERMINAL_URL || BASE_URL());
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid TERMINAL_URL');
  url.hash = '/' + page;
  return url.href;
}
const ADMIN_IDS = () => (process.env.TG_ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const PARTNER_LINK = () => process.env.PARTNER_LINK || 'https://po.trade';
const PARTNER_LINK_RU = () => process.env.PARTNER_LINK_RU || '';
const MIN_DEPOSIT = () => /^[1-9]\d{0,6}$/.test(process.env.MIN_DEPOSIT || '') ? Number(process.env.MIN_DEPOSIT) : 10;
const BASE_URL = () => (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN && 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN) || 'https://society044.com').replace(/\/+$/, '');
const MAX_FAILURES = 4; // первая ошибка и три повторные попытки
const BAN_HOURS = 24;        // бан в часах

let polling = false;
let pollOffset = 0;
let pollTimer = null;

// ── Telegram API helpers ─────────────────────────────────

function tgCall(method, body) {
  return new Promise((resolve, reject) => {
    const token = TOKEN();
    if (!token) return reject(new Error('TELEGRAM_BOT_TOKEN not set'));
    const data = JSON.stringify(body);
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${token}/${method}`,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); }
        catch { resolve({ ok: false, raw: buf }); }
      });
    });
    req.on('error', reject);
    req.setTimeout(method==='getUpdates'?45000:12000,()=>req.destroy(new Error('Telegram timeout')));
    req.write(data);
    req.end();
  });
}

function sendMsg(chatId, text, extra = {}) {
  return tgCall('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    ...extra,
  });
}

function sendWithButtons(chatId, text, buttons, extra = {}) {
  return sendMsg(chatId, text, {
    reply_markup: { inline_keyboard: buttons },
    ...extra,
  });
}

/**
 * Send a branded banner (photo hosted on our own server) with an HTML caption.
 * Falls back to a plain text message if Telegram can't fetch the image
 * (keeps the bot working even if the URL/deploy is temporarily unavailable).
 * Caption limit on Telegram photos is 1024 chars — keep captions short.
 */
async function sendBanner(chatId, imageName, caption, buttons = null) {
  const extra = buttons ? { reply_markup: { inline_keyboard: buttons } } : {};
  try {
    const r = await tgCall('sendPhoto', {
      chat_id: chatId,
      photo: bannerUrl(imageName),
      caption,
      parse_mode: 'HTML',
      ...extra,
    });
    if (r && r.ok) return r;
    console.error('[TG Bot] sendPhoto not ok:', r && (r.description || r.raw));
  } catch (e) {
    console.error('[TG Bot] sendPhoto failed:', e.message);
  }
  // Fallback: plain text so the user still gets the message
  return sendMsg(chatId, caption, extra);
}

function answerCallback(callbackId, text = '') {
  return tgCall('answerCallbackQuery', { callback_query_id: callbackId, text });
}

function isAdmin(userId) {
  return ADMIN_IDS().includes(String(userId));
}

// ── Database helpers ─────────────────────────────────────

async function getRequest(tgUserId) {
  return getOne('SELECT * FROM partner_requests WHERE tg_user_id = $1', [String(tgUserId)]);
}

async function getRequestByUid(poUid) {
  return getOne("SELECT * FROM partner_requests WHERE po_uid = $1 AND status IN ('pending','approved','rejected') ORDER BY (status = 'approved') DESC, (status = 'pending') DESC, id LIMIT 1", [String(poUid)]);
}

async function upsertRequest(tgUserId, tgUsername, poUid) {
  return query(`
    INSERT INTO partner_requests (tg_user_id, tg_username, po_uid, status, attempts_today, last_attempt_at)
    VALUES ($1, $2, $3, 'pending', 1, NOW())
    ON CONFLICT (tg_user_id) DO UPDATE SET
      po_uid = EXCLUDED.po_uid,
      tg_username = EXCLUDED.tg_username,
      status = 'pending', ban_until = NULL, reject_reason = NULL,
      attempts_today = partner_requests.attempts_today + 1,
      last_attempt_at = NOW(),
      updated_at = NOW()
    WHERE partner_requests.status IN ('none','rejected') OR (partner_requests.status='banned' AND partner_requests.ban_until<=NOW())
    RETURNING *
  `, [String(tgUserId), tgUsername || '', String(poUid)]);
}

// Count only failed submissions. A conditional update also prevents double admin rejections.
async function recordFailure(userId, request = null, reason = '') {
  if (!request) {
    await query("INSERT INTO partner_requests (tg_user_id) VALUES ($1) ON CONFLICT (tg_user_id) DO NOTHING", [String(userId)]);
  }
  const count = "CASE WHEN last_failure_at IS NULL OR last_failure_at <= NOW() - INTERVAL '24 hours' THEN 1 ELSE uid_failures + 1 END";
  return getOne(`
    UPDATE partner_requests SET
      uid_failures = ${count}, last_failure_at = NOW(), updated_at = NOW(),
      status = CASE WHEN (${count}) >= $2 THEN 'banned' WHEN $3::integer IS NULL THEN 'none' ELSE 'rejected' END,
      ban_until = CASE WHEN (${count}) >= $2 THEN NOW() + INTERVAL '24 hours' ELSE NULL END,
      reject_reason = $4
    WHERE tg_user_id=$1 AND (
      ($3::integer IS NULL AND (status IN ('none','rejected') OR (status='banned' AND ban_until<=NOW())))
      OR (id=$3 AND po_uid=$5 AND attempts_today=$6 AND status='pending')
    ) RETURNING uid_failures, ban_until
  `, [String(userId), MAX_FAILURES, request?.id ?? null, reason, request?.po_uid ?? null, request?.attempts_today ?? null]);
}

function attemptsImage(count) {
  const remaining = Math.max(1, Math.min(3, MAX_FAILURES - count));
  return `tg-attempts-${remaining}.jpg`;
}

function failureHint(count) {
  const remaining = MAX_FAILURES - count;
  return [
    count === 1 ? 'Первая ошибка не в счёт.' : '',
    remaining === 1 ? '<b>Осталась 1 попытка.</b>' : `<b>Осталось ${remaining} попытки.</b>`,
    'Если попытки закончатся, бот будет недоступен 24 часа.',
  ].filter(Boolean).join('\n');
}

// Bind every decision to an individual submission, not just a reusable UID.
const reviewQuery = `
  SELECT r.*, p.tag=t.tag AS registered, a.largest_usd_cents AS amount,
    h.po_uid IS NOT NULL AND h.verified_tg_id IS NULL AS needs_binding,
    (p.tag IS NOT NULL AND p.tag IS DISTINCT FROM t.tag
     OR c.tag IS NOT NULL AND c.tag IS DISTINCT FROM t.tag
     OR h.verified_tg_id IS NOT NULL AND h.verified_tg_id<>r.tg_user_id
     OR EXISTS (SELECT 1 FROM partner_requests x WHERE x.po_uid=r.po_uid AND x.status='approved')
    ) AS conflict
  FROM partner_requests r
  LEFT JOIN partner_link_tags t ON t.tg_user_id=r.tg_user_id
  LEFT JOIN partner_registrations p ON p.po_uid=r.po_uid
  LEFT JOIN partner_credits c ON c.po_uid=r.po_uid
  LEFT JOIN partner_legacy_referrals h ON h.po_uid=r.po_uid
  LEFT JOIN partner_access_credits a ON a.tag=t.tag AND a.po_uid=r.po_uid
  WHERE r.status='pending'`;

async function approveRequest(request) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Concurrent approvals on different Telegram rows must serialize by UID.
    await client.query('SELECT pg_advisory_xact_lock(440, $1::integer)',[request.po_uid]);
    const locked = await client.query(
      reviewQuery + ' AND r.id=$1 AND r.po_uid=$2 AND r.attempts_today=$3 FOR UPDATE OF r',
      [request.id,request.po_uid,request.attempts_today]
    );
    if (!locked.rows.length || locked.rows[0].conflict) {
      await client.query('ROLLBACK');
      return null;
    }
    const code = await codes.insertCode(client);
    await client.query("UPDATE partner_requests SET status='approved', invite_code=$1, updated_at=NOW() WHERE id=$2", [code,request.id]);
    await client.query('COMMIT');
    return code;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}

// ── Message handlers ─────────────────────────────────────

function html(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const loginButton = () => ({ text: 'Войти в терминал', url: terminalUrl('login') });
const accessButton = { text: 'Получить доступ', callback_data: 'join_team' };
const refreshButton = { text: 'Обновить статус', callback_data: 'access_status' };

function inviteText(code) {
  return [
    '<b>Доступ открыт</b> 🖤',
    '',
    'Вот твой инвайт-код — введи его при создании аккаунта SOCIETY 044:',
    '',
    `<code>${code}</code>`,
    '',
    'Код одноразовый и только для тебя, не пересылай его.',
  ].join('\n');
}

const registerLabel = 'Создать аккаунт';
const loginText = '<b>С возвращением!</b>\n\nВходи с почтой и паролем от SOCIETY 044 — инвайт-код больше не нужен.';

function sendInvite(chatId, code, url) {
  return sendBanner(chatId, 'tg-approved.jpg', inviteText(code), [[{ text: registerLabel, url }]]);
}

async function showAccess(chatId, request) {
  const code = await getOne('SELECT used_by FROM invite_codes WHERE code = $1', [request.invite_code]);
  if (!code) return sendBanner(chatId, 'tg-support.jpg', 'Код доступа не найден. Напиши в поддержку — @society044.');
  if (code.used_by != null) {
    return sendBanner(chatId, 'tg-login.jpg', loginText, [[loginButton()]]);
  }
  return sendInvite(chatId, request.invite_code, terminalUrl('register'));
}

function pendingText(poUid) {
  return [
    '<b>Заявка на проверке</b>',
    `UID <code>${html(poUid)}</code>`,
    '',
    'Администратор вручную проверит регистрацию и пополнение в Pocket Option. Ответ придёт в этот чат.',
    '',
    'Если уже пополнил счёт, повторять платёж не нужно. Ошибся в номере? Нажми «Сменить UID».',
  ].join('\n');
}

function showPending(chatId, request) {
  const change = {text:'Сменить UID', callback_data:`change_uid:${request.id}:${request.attempts_today}`};
  return sendBanner(chatId,'tg-review.jpg',pendingText(request.po_uid),[[refreshButton,change]]);
}

async function changeUid(chatId, data) {
  const [,id,attempt] = data.split(':');
  const changed = await getOne(`
    UPDATE partner_requests SET po_uid=NULL, status='none', updated_at=NOW()
    WHERE tg_user_id=$1 AND id::text=$2 AND attempts_today::text=$3 AND status='pending'
    RETURNING id
  `, [String(chatId),id,attempt]);
  return changed ? sendBanner(chatId, 'tg-uid.jpg', idHint) : sendMsg(chatId, 'Эта кнопка уже неактуальна. Нажми /start — покажу текущий статус.');
}

function showLimit(chatId, until) {
  const minutes = until ? Math.max(1, Math.ceil((new Date(until).getTime() - Date.now()) / 60000)) : BAN_HOURS * 60;
  const hours = Math.floor(minutes / 60);
  const time = [hours && hours + ' ч', minutes % 60 && minutes % 60 + ' мин'].filter(Boolean).join(' ');
  return sendBanner(chatId, 'tg-pause.jpg', `<b>Бот на паузе</b> ⏳\n\nПопытки закончились, поэтому доступ к боту заблокирован на 24 часа. Снова можно будет через ${time}.\n\nПока ждёшь — сверь номер счёта в профиле Pocket Option.`);
}

async function handleStart(msg) {
  const chatId = msg.chat.id;
  const request = await getRequest(msg.from.id);
  if (request?.status === 'approved' && request.invite_code) return showAccess(chatId, request);
  if (request?.status === 'pending') return showPending(chatId, request);
  if (request?.status === 'rejected') return sendBanner(chatId,'tg-rejected.jpg',
    rejectionText(request.po_uid,request.reject_reason,request.uid_failures),[[accessButton]]);
  if (request?.status === 'banned' && new Date(request.ban_until) > new Date()) {
    return showLimit(chatId, request.ban_until);
  }

  return sendBanner(chatId, 'tg-welcome.jpg', welcomeText(msg.from.first_name), [[accessButton], [loginButton()]]);
}

function welcomeText(firstName) {
  const name = firstName ? ', ' + html(firstName) : '';
  return [
    '<b>SOCIETY 044</b>',
    '',
    `Привет${name} 🖤`,
    '',
    'Здесь закрытый терминал: сигналы по валютным парам, AI-разбор скриншотов графика и калькулятор позиций.',
    '',
    'Жми «Получить доступ» — расскажу, как попасть внутрь 👇',
  ].join('\n');
}

function accessButtons(tag) {
  const partnerLink = partner.trackedLink(PARTNER_LINK(), tag);
  const partnerLinkRu = partner.trackedLink(PARTNER_LINK_RU(), tag);
  return partnerLinkRu ? [
    [{ text: 'Регистрация · Россия 🇷🇺', url: partnerLinkRu }],
    [{ text: 'Регистрация · другие страны 🌍', url: partnerLink }],
  ] : [[{ text: 'Регистрация в Pocket Option 🌍', url: partnerLink }]];
}

function accessText() {
  return [
    '<b>Как получить доступ</b> 🔑',
    '',
    '1. Зарегистрируйся в Pocket Option по нашей партнёрской ссылке ниже.',
    `2. Пополни счёт от <b>${MIN_DEPOSIT()} $</b> одним платежом.`,
    '3. Пришли сюда UID — номер счёта из профиля, например <code>123456789</code>.',
    '',
    'Администратор проверит заявку вручную. После одобрения я пришлю сюда одноразовый инвайт-код.',
    '',
    'Уже выполнил условия? Просто пришли UID. Повторно пополнять счёт не нужно.',
    '',
    'Пароли и коды из SMS мы никогда не спрашиваем 🔒',
  ].join('\n');
}

async function handleJoinTeam(chatId, callbackId) {
  await answerCallback(callbackId);
  return sendBanner(chatId, 'tg-access.jpg', accessText(), accessButtons(await partner.linkTag(chatId)));
}

const idHint = '<b>Как отправить UID</b>\n\nОткрой профиль Pocket Option и скопируй номер счёта целиком, без пробелов и подписей.\n\nНапример: <code>123456789</code> — только со своим номером.\nПароль и коды из SMS не нужны.';

async function handleUidInput(msg) {
  const chatId = msg.chat.id, tgUserId = msg.from.id, tgUsername = msg.from.username || '';
  const poUid = msg.text.trim().replace(/^(?:uid|id)\s*[:#-]?\s*/i,'');
  const existing = await getRequest(tgUserId);
  if (existing?.status === 'approved' && existing.invite_code) return showAccess(chatId, existing);
  if (existing?.status === 'pending') return showPending(chatId, existing);

  const valid = partner.validUid(poUid);
  const taken = valid && await getRequestByUid(poUid);
  // An unverified submission must not block a matching partner attribution.
  const bound = taken && (taken.status === 'approved' || (!partner.enabled() && taken.status === 'pending'));
  if (!valid || (bound && String(taken.tg_user_id) !== String(tgUserId))) {
    const failure = await recordFailure(tgUserId);
    if (!failure) return handleStart(msg);
    if (failure.ban_until) return showLimit(chatId, failure.ban_until);
    const hint = '\n\n' + failureHint(failure.uid_failures);
    return valid
      ? sendBanner(chatId, 'tg-uid-taken.jpg', '<b>UID уже привязан</b>\n\nЭтот номер закреплён за другим участником SOCIETY 044. Проверь UID в профиле Pocket Option и пришли свой.' + hint)
      : sendBanner(chatId, attemptsImage(failure.uid_failures), idHint + hint);
  }
  const saved = await upsertRequest(tgUserId, tgUsername, poUid);
  if (!saved.rowCount) return handleStart(msg);
  const request = saved.rows[0];
  const row = await reviewById(request.id,request.attempts_today);
  if (!row) return handleStart(msg);
  await Promise.all([...new Set(ADMIN_IDS())].filter(id=>/^[1-9]\d+$/.test(id)).map(async id=>{
    try {
      if (!(await reviewCard(id,row)).ok) throw Error('delivery');
    } catch { console.error('[TG Bot] Admin notice failed. Request remains in /pending.'); }
  }));
  return showPending(chatId, request);
}

const reviewKey = r => `${r.id}:${r.attempts_today}`;
const reviewById = (id,attempt) => getOne(reviewQuery+' AND r.id=$1 AND r.attempts_today=$2',[id,attempt]);

function reviewCard(chatId,r) {
  const key=reviewKey(r);
  const payment=r.amount ? (Number(r.amount)/100).toFixed(2)+' $' : 'нет данных';
  const lines=[
    `<b>Заявка №${r.id} · ручная проверка</b>`,
    `UID <code>${html(r.po_uid)}</code>`,
    `Telegram <code>${r.tg_user_id}</code>`+(r.tg_username?' · @'+html(r.tg_username):''),
    '',
    r.conflict ? 'Есть другая привязка. Одобрение заблокировано.' :
      'Регистрация по ссылке — '+(r.registered?'подтверждена':'нет данных'),
    ...(!r.conflict?[`Наибольшее зачисление — ${payment} · минимум ${MIN_DEPOSIT()} $`,
      'Сверь владельца, регистрацию и платёж в кабинете партнёра перед одобрением.']:[]),
    r.needs_binding?'Старый UID. Проверь владельца.':'',
  ];
  const actions=[{text:'Отклонить',callback_data:'review:no:'+key}];
  if (!r.conflict) actions.unshift({text:'Одобрить',callback_data:'review:yes:'+key});
  return sendWithButtons(chatId,lines.join('\n').trim(),[actions,[{text:'Обновить данные',callback_data:'review:view:'+key}]]);
}

async function reviewCallback(cb) {
  const chatId=cb.message.chat.id;
  const match=/^review:(yes|no|view|page):(\d{1,10}):(\d{1,10})$/.exec(cb.data);
  if (!match || !isAdmin(chatId) || cb.from.id!==chatId || cb.from.is_bot ||
      !cb.message.reply_markup?.inline_keyboard?.flat().some(b=>b.callback_data===cb.data))
    return answerCallback(cb.id,'Кнопка недоступна.');
  await answerCallback(cb.id);
  const [,action,id,attempt]=match;
  if (action==='page') return handlePending({chat:cb.message.chat,from:cb.from},Number(id));
  const req=await reviewById(id,attempt);
  if (!req) return sendMsg(chatId,'Заявка уже обработана или изменена. Актуальный список — /pending.');
  if (action==='view') return reviewCard(chatId,req);
  if (action==='yes') await deliverApproval(chatId,req);
  else await deliverRejection(chatId,req,'Не подтверждено');
  if (!(await reviewById(id,attempt))) {
    await tgCall('editMessageReplyMarkup',{chat_id:chatId,message_id:cb.message.message_id,
      reply_markup:{inline_keyboard:[]}}).catch(()=>{});
  }
}

async function manualCommand(msg,approve) {
  const chatId=msg.chat.id;
  if (!isAdmin(chatId) || msg.from.id!==chatId || msg.from.is_bot) return;
  const [,uid,...args]=msg.text.trim().split(/\s+/);
  if (!partner.validUid(uid) || (approve && args.length))
    return sendMsg(chatId,approve?'Формат команды\n<code>/approve UID</code>':'Формат команды\n<code>/reject UID [причина]</code>');
  const rows=await getAll(reviewQuery+' AND r.po_uid=$1 LIMIT 2',[uid]);
  if (!rows.length) return sendMsg(chatId,'Нет ожидающей заявки с этим UID.');
  if (rows.length!==1) return sendMsg(chatId,'Несколько заявок с таким UID. Выбери нужный Telegram ID через /pending.');
  if (approve) return deliverApproval(chatId,rows[0]);
  return deliverRejection(chatId,rows[0],args.join(' ').slice(0,350)||'Не подтверждено');
}

async function deliverApproval(chatId,req) {
  if(req.conflict)return sendMsg(chatId,'У UID другая привязка. Проверь владельца.');
  const poUid=req.po_uid;
  const url = terminalUrl('register');
  const code = await approveRequest(req);
  if (!code) return sendMsg(chatId, 'Заявка уже обработана или изменена.');

  try {
    const sent = await sendInvite(req.tg_user_id, code, url);
    if (!sent.ok) throw Error('delivery_failed');
  } catch {
    return sendMsg(chatId, `Заявка ${poUid} одобрена, но Telegram не доставил код. Пользователь может получить его через /start.`);
  }
  await sendMsg(chatId, `<b>Заявка одобрена</b>\n\nID   <code>${poUid}</code>\nКод отправлен пользователю.`);
}

async function deliverRejection(chatId,req,reason) {
  const poUid=req.po_uid;
  const failure = await recordFailure(req.tg_user_id, req, reason);
  if (!failure) return sendMsg(chatId,'Заявка уже обработана или изменена.');
  await sendMsg(chatId, `<b>Заявка отклонена</b>\n\nID   <code>${poUid}</code>\n${html(reason)}`);

  try {
    if (failure.ban_until) return await showLimit(req.tg_user_id, failure.ban_until);
    const sent = await sendBanner(req.tg_user_id, 'tg-rejected.jpg', rejectionText(poUid, reason, failure.uid_failures), [
      [accessButton],
    ]);
    if (!sent.ok) throw Error('delivery_failed');
  } catch {
    await sendMsg(chatId, 'Telegram не доставил ответ пользователю.');
  }
}

function rejectionText(poUid, reason, failures = 1) {
  return [
    '<b>Не получилось подтвердить доступ</b>',
    '',
    `UID: <code>${poUid}</code>`,
    ...(reason && reason !== 'Не подтверждено' ? ['', html(reason)] : []),
    '',
    'Проверь UID и условия доступа перед повторной заявкой. Если всё верно, напиши в поддержку @society044.',
    '', failureHint(failures),
  ].join('\n');
}

async function handlePending(msg,offset=0) {
  const chatId=msg.chat.id;
  if (!isAdmin(chatId) || msg.from.id!==chatId || msg.from.is_bot) return;
  const rows = await getAll(
    `SELECT r.*, h.po_uid IS NOT NULL AND h.verified_tg_id IS NULL AS needs_binding
     FROM partner_requests r LEFT JOIN partner_legacy_referrals h ON h.po_uid=r.po_uid
     WHERE r.status='pending' ORDER BY r.updated_at, r.id LIMIT 11 OFFSET $1`,[offset]
  );
  if (!rows.length) return offset ? handlePending(msg) : sendMsg(chatId,'Нет UID в ожидании подтверждения.');
  const buttons=rows.slice(0,10).map(r=>[{
    text:`${r.po_uid} · TG ${r.tg_user_id}`+(r.needs_binding?' · Проверь владельца':''),
    callback_data:'review:view:'+reviewKey(r)
  }]);
  const nav=[];
  if(offset)nav.push({text:'Назад',callback_data:`review:page:${Math.max(0,offset-10)}:0`});
  if(rows.length>10)nav.push({text:'Далее',callback_data:`review:page:${offset+10}:0`});
  if(nav.length)buttons.push(nav);
  return sendWithButtons(chatId,'<b>Ожидают подтверждения</b>\nВыбери заявку по UID и Telegram ID.',buttons);
}

async function handleStats(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, 'Эта команда доступна только администратору.');
    return;
  }

  const stats = await getOne(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) as pending,
      SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END) as approved,
      SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) as rejected,
      SUM(CASE WHEN status = 'banned' THEN 1 ELSE 0 END) as banned
    FROM partner_requests
  `);

  await sendMsg(chatId, [
    `<b>Заявки · ${stats.total}</b>`,
    ``,
    `Ожидают подтверждения   ${stats.pending || 0}`,
    `Одобрены   ${stats.approved || 0}`,
    `Отклонены   ${stats.rejected || 0}`,
    `Временная блокировка   ${stats.banned || 0}`,
  ].join('\n'));
}

// Preview never calls a registration handler. Only button labels are reused.
function previewPage(index, firstName) {
  const exampleId = '000000000';
  const pages = [
    ['tg-welcome.jpg', welcomeText(firstName), [accessButton.text, loginButton().text]],
    ['tg-access.jpg', accessText(), accessButtons().flat().map(button => button.text)],
    ['tg-review.jpg', pendingText(exampleId), [refreshButton.text, 'Сменить UID']],
    ['tg-rejected.jpg', rejectionText(exampleId,'Не подтверждено'), [accessButton.text]],
    ['tg-approved.jpg', inviteText('S044-XXXX-XXXX'), [registerLabel]],
    ['tg-login.jpg', loginText, [loginButton().text]],
  ];
  const [photo, text, labels = []] = pages[index];
  const caption = [
    `<i>Предпросмотр · ${index + 1} из ${pages.length}</i>`,
    '',
    text,
  ].join('\n');
  const buttons = labels.map(label => [{ text: label, callback_data: 'preview:sample' }]);
  const nav = [];
  if (index > 0) nav.push({ text: 'Назад', callback_data: 'preview:' + (index - 1) });
  if (index < pages.length - 1) nav.push({ text: 'Далее', callback_data: 'preview:' + (index + 1) });
  nav.push({ text: 'Закрыть', callback_data: 'preview:close' });
  buttons.push(nav);
  return { photo, caption, buttons };
}

function openPreview(msg) {
  if (!isAdmin(msg.from.id)) return sendMsg(msg.chat.id, 'Эта команда доступна только администратору.');
  const page = previewPage(0, msg.from.first_name);
  return sendBanner(msg.chat.id, page.photo, page.caption, page.buttons);
}

async function previewCallback(cb) {
  const msg = cb.message;
  const chatId = msg.chat.id;
  if (!isAdmin(cb.from.id) || chatId !== cb.from.id) {
    return answerCallback(cb.id, 'Только для администраторов.');
  }
  const active = msg.reply_markup?.inline_keyboard?.flat().some(b => b.callback_data === cb.data);
  if (!active || !/^preview:([0-5]|close|sample)$/.test(cb.data)) {
    return answerCallback(cb.id, 'Открой просмотр заново через /preview.');
  }
  if (cb.data === 'preview:sample') {
    return answerCallback(cb.id, 'Это пример кнопки. Для просмотра используй «Назад» и «Далее».');
  }
  await answerCallback(cb.id);
  const target = { chat_id: chatId, message_id: msg.message_id };
  const isPhoto = Boolean(msg.photo?.length);
  let result;
  if (cb.data === 'preview:close') {
    const done = 'Предпросмотр закрыт.';
    result = await tgCall(isPhoto ? 'editMessageCaption' : 'editMessageText', {
      ...target, ...(isPhoto ? { caption: done } : { text: done }),
      reply_markup: { inline_keyboard: [] },
    });
  } else {
    const page = previewPage(Number(cb.data.slice('preview:'.length)), cb.from.first_name);
    const reply_markup = { inline_keyboard: page.buttons };
    result = isPhoto
      ? await tgCall('editMessageMedia', {
          ...target, reply_markup,
          media: { type: 'photo', media: bannerUrl(page.photo), caption: page.caption, parse_mode: 'HTML' },
        })
      : await tgCall('editMessageText', { ...target, reply_markup, text: page.caption, parse_mode: 'HTML' });
  }
  if (!result.ok && !result.description?.includes('message is not modified')) {
    await sendMsg(chatId, 'Не удалось обновить сообщение. Открой просмотр заново через /preview.');
  }
}

async function bindLegacy(msg) {
  const {id} = msg.from;
  if (!Number.isSafeInteger(id) || id !== msg.chat.id || msg.from.is_bot || !isAdmin(id)) return;
  const [,uid,owner,...extra] = msg.text.trim().split(/\s+/);
  if (!partner.enabled() || !partner.validUid(uid) || !/^[1-9]\d{0,15}$/.test(owner || '') || extra.length) {
    return sendMsg(id,'Только после проверки владельца отправь <code>/bindlegacy UID TelegramID</code>. Одного номера счёта недостаточно.');
  }
  const pending = await getOne("SELECT id FROM partner_requests WHERE po_uid=$1 AND tg_user_id=$2 AND status='pending'",[uid,owner]);
  if (!pending) return sendMsg(id,'Нет подходящей заявки.');
  await partner.linkTag(owner);
  const bound = await getOne(`
    UPDATE partner_legacy_referrals h
    SET verified_tg_id=$2, verified_by=$3, verified_at=now()
    FROM partner_requests r JOIN partner_link_tags t ON t.tg_user_id=r.tg_user_id
    WHERE h.po_uid=$1 AND r.po_uid=h.po_uid AND r.tg_user_id=$2 AND r.status='pending'
      AND h.verified_tg_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM partner_legacy_referrals a WHERE a.verified_tg_id=$2)
      AND NOT EXISTS (SELECT 1 FROM partner_requests a WHERE a.po_uid=$1 AND a.status='approved')
      AND NOT EXISTS (SELECT 1 FROM partner_registrations p WHERE p.po_uid=$1 AND p.tag<>t.tag)
      AND NOT EXISTS (SELECT 1 FROM partner_credits c WHERE c.po_uid=$1 AND c.tag<>t.tag)
    RETURNING h.po_uid
  `,[uid,owner,String(id)]);
  if (!bound) return sendMsg(id,'Привязка не изменена. Проверь UID, владельца и предыдущие привязки.');
  return sendMsg(id,'Владелец подтверждён. После проверки зачисления одобри заявку через /pending.');
}

async function handleHelp(msg) {
  const chatId = msg.chat.id;

  if (isAdmin(msg.from.id)) {
    await sendMsg(chatId, [
      `<b>Команды администратора</b>`,
      ``,
      `/preview — посмотреть все этапы доступа`,
      `/testflow — проверить выдачу инвайта в изоляции`,
      `/diagnostics — проверить настройки и базу`,
      `/pending — ожидающие заявки`,
      '/ticks — состояние архива OTC',
      '/bindlegacy UID TelegramID — привязать старый UID после проверки владельца',
      '/approve UID — одобрить после проверки', '/reject UID [причина] — отклонить',
      `/stats — статистика`,
      `/help — эта справка`,
    ].join('\n'));
  } else {
    await sendBanner(chatId, 'tg-help.jpg', [
      '<b>Помощь</b>',
      '',
      'Чтобы получить доступ, пришли UID — номер счёта из профиля Pocket Option. Например: <code>123456789</code>. Пароли и коды из SMS не нужны.',
      '',
      'Администратор проверяет заявки вручную. Нажми /start, чтобы узнать статус или получить уже одобренный код.',
      '',
      'Аккаунт в терминале уже создан? Входи с почтой и паролем.',
      '',
      'Остались вопросы — пиши в поддержку @society044.',
    ].join('\n'), [[accessButton], [loginButton()]]);
  }
}

// ── Long polling ─────────────────────────────────────────

async function activeBan(id) {
  if (isAdmin(id)) return null;
  return getOne("SELECT ban_until FROM partner_requests WHERE tg_user_id=$1 AND status='banned' AND ban_until>NOW()", [String(id)]);
}

async function processUpdate(upd) {
  try {
    // Callback query (button press)
    if (upd.callback_query) {
      const cb = upd.callback_query;
      const data = cb.data;
      const chatId = cb.message?.chat?.id;
      if (!chatId || cb.message.chat.type !== 'private') return;

      const ban = await activeBan(cb.from.id);
      if (ban) { await answerCallback(cb.id); return showLimit(chatId, ban.ban_until); }
      if (data?.startsWith('review:')) return await reviewCallback(cb);
      if (data?.startsWith('preview:')) {
        await previewCallback(cb);
      } else if (/^change_uid:\d+:\d+$/.test(data) && cb.from.id === chatId) {
        await answerCallback(cb.id);
        await changeUid(chatId, data);
      } else if (data === 'access_status' && cb.from.id === chatId) {
        await answerCallback(cb.id);
        await handleStart({from:cb.from, chat:cb.message.chat});
      } else if (data === 'join_team') {
        await handleJoinTeam(chatId, cb.id);
      } else if (data === 'unban') {
        await answerCallback(cb.id, 'Бот снова станет доступен через 24 часа');
      } else {
        await answerCallback(cb.id);
      }
      return;
    }

    // Text message
    const msg = upd.message;
    if (!msg || !msg.text || msg.chat.type !== 'private' || msg.from?.id!==msg.chat.id || msg.from.is_bot) return;

    const text = msg.text.trim();
    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, ''); // strip @botname

    if (cmd === '/testflow' || cmd === '/diagnostics' || cmd === '/ticks') {
      if (!Number.isSafeInteger(msg.from.id) || msg.from.id !== msg.chat.id ||
          msg.from.is_bot || !isAdmin(msg.from.id)) return;
      if (cmd === '/ticks') return await sendMsg(msg.chat.id,require('./otc-archive').report());
      const checks = require('./admin-checks');
      const result = cmd === '/diagnostics'
        ? await checks.diagnostics(MIN_DEPOSIT())
        : await checks.testflow();
      return await sendMsg(msg.chat.id, result);
    }

    const ban = await activeBan(msg.from.id);
    if (ban) return showLimit(msg.chat.id, ban.ban_until);
    switch (cmd) {
      case '/preview': return await openPreview(msg);
      case '/start':
        if (text.split(/\s+/)[1] === 'preview') return await openPreview(msg);
        return handleStart(msg);
      case '/help':    return handleHelp(msg);
      case '/bindlegacy': return await bindLegacy(msg);
      case '/approve': return await manualCommand(msg,true);
      case '/reject':  return await manualCommand(msg,false);
      case '/pending': return await handlePending(msg);
      case '/stats':   return handleStats(msg);
      default:
        // Check if it looks like a UID (number or ID+number)
        if (/^(?:u?id\s*[:#-]?\s*)?[0-9][0-9\s.-]*$/i.test(text) || /^(?=.*\d{4})[a-z0-9]{7,9}$/i.test(text)) {
          return await handleUidInput(msg);
        }
        // Unknown text — show hint
        if (!text.startsWith('/')) {
          await sendBanner(msg.chat.id, 'tg-uid.jpg', idHint + '\n\nУсловия и статус заявки — /start.');
        }
    }
  } catch (err) {
    console.error('[TG Bot] Error processing update:', err.message);
  }
}

async function poll() {
  if (!polling) return;
  try {
    const result = await tgCall('getUpdates', {
      offset: pollOffset,
      timeout: 30,
      allowed_updates: ['message', 'callback_query'],
    });

    if (result.ok && result.result?.length) {
      for (const upd of result.result) {
        pollOffset = upd.update_id + 1;
        await processUpdate(upd);
      }
    }
  } catch (err) {
    console.error('[TG Bot] Poll error:', err.message);
    // Wait before retrying on error
    await new Promise(r => setTimeout(r, 5000));
  }

  if (polling) {
    pollTimer = setTimeout(poll, 500);
  }
}

// ── Public API ───────────────────────────────────────────

function start() {
  if (!TOKEN()) {
    console.log('[TG Bot] TELEGRAM_BOT_TOKEN not set — bot disabled');
    return;
  }

  if (!ADMIN_IDS().length) {
    console.log('[TG Bot] WARNING: TG_ADMIN_IDS not set — no admin notifications');
  }

  polling = true;
  console.log('[TG Bot] Starting long-poll...');

  // Set bot commands
  tgCall('setMyCommands', {
    commands: [
      { command: 'start', description: 'Доступ к терминалу и статус заявки' },
      { command: 'help', description: 'Где найти ID и как войти' },
    ],
  }).catch(() => {});

  poll();
}

function stop() {
  polling = false;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  console.log('[TG Bot] Stopped');
}

module.exports = { start, stop, processUpdate, partnerPostback: partner.endpoint() };
