/**
 * Society 044 — Telegram Bot для верификации партнёров Pocket Option.
 *
 *   /start → условия доступа, статус заявки или вход в терминал
 *   «Получить доступ» → инструкция и персональные партнёрские ссылки
 *   Пользователь отправляет PO UID (число)  →  заявка сохраняется
 *   Бот сопоставляет UID, персональную метку и зачисление Pocket Partners.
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
const BASE_URL = () => (process.env.PUBLIC_URL || (process.env.RAILWAY_PUBLIC_DOMAIN && 'https://' + process.env.RAILWAY_PUBLIC_DOMAIN) || 'https://society044-bot-production.up.railway.app').replace(/\/+$/, '');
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
    RETURNING id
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
      OR (id=$3 AND po_uid=$5 AND status='pending')
    ) RETURNING uid_failures, ban_until
  `, [String(userId), MAX_FAILURES, request?.id ?? null, reason, request?.po_uid ?? null]);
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

async function approveRequest(request) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const locked = await client.query(
      "SELECT id FROM partner_requests WHERE id = $1 AND po_uid = $2 AND status = 'pending' FOR UPDATE",
      [request.id,request.po_uid]
    );
    if (!locked.rows.length) {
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

function pendingText(poUid, registered = false, credited = false) {
  const uid = `<code>${poUid}</code>`;
  if (!registered) return `<b>UID пока не найден</b> 🔎\n${uid}\n\nРегистрация по нашей ссылке ещё не видна. Проверь номер в профиле Pocket Option или нажми «Обновить статус» чуть позже — данные иногда приходят с задержкой.`;
  const note = credited
    ? `Депозит пока ниже минимума — нужен один платёж от ${MIN_DEPOSIT()} $.`
    : `Осталось пополнить счёт от ${MIN_DEPOSIT()} $ одним платежом.`;
  return `<b>UID найден</b> ✅\n${uid}\n\n${note}\nКак только зачисление пройдёт, инвайт-код придёт сюда сам. Если уже пополнил — повторять платёж не нужно.`;
}

function statusButtons(request, registered) {
  const change = {text:'Сменить UID', callback_data:`change_uid:${request.id}:${request.attempts_today}`};
  return [[registered ? {text:'Проверить депозит',callback_data:'access_status'} : refreshButton, change]];
}

async function showPending(chatId, poUid) {
  if (!partner.enabled()) return sendBanner(chatId, 'tg-saved.jpg', 'UID сохранён. Автоматическая выдача временно недоступна — загляни позже через /start.');
  if (await autoApprove(poUid, chatId)) return;
  const current = await getOne(`
    SELECT r.*, t.tag, p.tag=t.tag AS registered,
      CASE WHEN c.tag=t.tag THEN c.largest_usd_cents END AS amount,
      legacy.po_uid IS NOT NULL AND p.po_uid IS NULL AND c.po_uid IS NULL AS historical,
      legacy.verified_tg_id IS NOT DISTINCT FROM r.tg_user_id AS verified_owner
    FROM partner_requests r
    LEFT JOIN partner_link_tags t ON t.tg_user_id=r.tg_user_id
    LEFT JOIN partner_registrations p ON p.po_uid=r.po_uid
    LEFT JOIN partner_access_credits c ON c.po_uid=r.po_uid
    LEFT JOIN partner_legacy_referrals legacy ON legacy.po_uid=r.po_uid
    WHERE r.tg_user_id=$1
  `, [String(chatId)]);
  if (current?.status === 'approved') return showAccess(chatId, current);
  if (current?.status !== 'pending' || current.po_uid !== poUid) return;
  const registered = current.registered || !!current.amount || current.historical;
  const buttons = statusButtons(current,registered);
  if (current.historical && !current.verified_owner) return sendBanner(chatId, 'tg-support.jpg',
    `<b>UID найден</b>\n<code>${poUid}</code>\n\nЧтобы привязать этот аккаунт, напиши в поддержку — @society044. Повторять платёж не нужно.`,
    [[refreshButton, buttons[0][1]]]);
  if (!current.tag) return sendBanner(chatId, 'tg-access.jpg',
    'Сначала нажми «Получить доступ» — там ссылка для регистрации. Если аккаунт в Pocket Option уже есть, напиши в поддержку — @society044.',
    [[accessButton], ...buttons]);
  if (Number(current.amount) >= MIN_DEPOSIT()*100) {
    if (await autoApprove(poUid, chatId)) return;
    return handleConfirmedRace(chatId);
  }
  if (!registered) buttons.push([accessButton]);
  const image = !registered ? 'tg-uid-missing.jpg' : current.amount ? 'tg-deposit-low.jpg' : 'tg-deposit.jpg';
  return sendBanner(chatId, image, pendingText(poUid,registered,!!current.amount), buttons);
}

async function handleConfirmedRace(chatId) {
  const request = await getRequest(chatId);
  if (request?.status === 'approved') return showAccess(chatId,request);
  return sendBanner(chatId,'tg-credited.jpg','Зачисление получено ✅ Нажми /start, чтобы забрать инвайт-код. Повторять платёж не нужно.');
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
  if (request?.status === 'pending') return showPending(chatId, request.po_uid);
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
    '1. Зарегистрируйся в Pocket Option по кнопке ниже.',
    `2. Пополни счёт от <b>${MIN_DEPOSIT()} $</b> одним платежом.`,
    '3. Пришли сюда UID — номер счёта из профиля, например <code>123456789</code>.',
    '',
    'Как только депозит зачислится, инвайт-код придёт в этот чат сам.',
    '',
    'Уже регистрировался по нашей ссылке? Просто пришли UID.',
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
  if (existing?.status === 'pending') return showPending(chatId, existing.po_uid);

  const valid = partner.validUid(poUid);
  const taken = valid && await getRequestByUid(poUid);
  // An unverified submission must not reserve someone else's UID.
  const bound = taken && (!partner.enabled() || taken.status === 'approved');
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
  return showPending(chatId, poUid);
}

async function autoApprove(uid, chatId = null) {
  if (!partner.enabled()) return false;
  const request = await getOne(`
    SELECT r.* FROM partner_requests r
      JOIN partner_link_tags t ON t.tg_user_id=r.tg_user_id
      JOIN partner_access_credits c ON c.tag=t.tag AND c.po_uid=r.po_uid
    WHERE r.status='pending' AND r.po_uid=$1 AND c.largest_usd_cents >= $2
      AND ($3::text IS NULL OR r.tg_user_id=$3)
      AND NOT EXISTS (SELECT 1 FROM partner_requests a WHERE a.po_uid=r.po_uid AND a.status='approved')
  `, [uid, MIN_DEPOSIT()*100, chatId == null ? null : String(chatId)]);
  if (!request) return false;
  const code = await approveRequest(request);
  if (!code) return false;
  try {
    const sent = await sendInvite(request.tg_user_id, code, terminalUrl('register'));
    if (!sent.ok) throw Error('delivery');
  } catch {
    // The verified user can retrieve the same code with /start.
    console.error('[Partner] Invite delivery failed');
  }
  return true;
}

async function handleApprove(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, 'Эта команда доступна только администратору.');
    return;
  }

  const args = (msg.text || '').split(/\s+/);
  const poUid = args[1];
  if (!poUid) {
    await sendMsg(chatId, 'Формат команды\n<code>/approve UID</code>');
    return;
  }

  const req = await getRequestByUid(poUid);
  if (!req) {
    await sendMsg(chatId, `Заявка с ID <code>${html(poUid)}</code> не найдена.`);
    return;
  }

  if (req.status === 'approved') {
    await sendMsg(chatId, `Заявка с ID <code>${poUid}</code> уже одобрена.\n\n<code>${req.invite_code}</code>`);
    return;
  }

  const url = terminalUrl('register');
  const code = await approveRequest(req);
  if (!code) return sendMsg(chatId, 'Заявка уже обработана или изменена.');

  try {
    const sent = await sendInvite(req.tg_user_id, code, url);
    if (!sent.ok) throw Error('delivery_failed');
  } catch {
    return sendMsg(chatId, `Заявка ${poUid} одобрена, но Telegram не доставил код. Пользователь может получить его через /start.`);
  }
  await sendMsg(chatId, `<b>Заявка одобрена</b>\n\nID   <code>${poUid}</code>\nКод отправлен пользователю.\n\n<code>${code}</code>`);
}

async function handleReject(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, 'Эта команда доступна только администратору.');
    return;
  }

  const args = (msg.text || '').split(/\s+/);
  const poUid = args[1];
  const reason = args.slice(2).join(' ') || 'Не подтверждено';
  if (!poUid) {
    await sendMsg(chatId, 'Формат команды\n<code>/reject UID [причина]</code>');
    return;
  }

  const req = await getRequestByUid(poUid);
  if (!req) {
    await sendMsg(chatId, `Заявка с ID <code>${html(poUid)}</code> не найдена.`);
    return;
  }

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
    ...(reason !== 'Не подтверждено' ? ['', html(reason)] : []),
    '',
    'Проверь номер в профиле Pocket Option и пришли UID ещё раз.',
    '', failureHint(failures),
  ].join('\n');
}

async function handlePending(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, 'Эта команда доступна только администратору.');
    return;
  }

  const rows = await getAll(
    `SELECT r.*, h.po_uid IS NOT NULL AND h.verified_tg_id IS NULL AS needs_binding
     FROM partner_requests r LEFT JOIN partner_legacy_referrals h ON h.po_uid=r.po_uid
     WHERE r.status='pending' ORDER BY r.updated_at DESC LIMIT 20`
  );

  if (!rows.length) {
    await sendMsg(chatId, 'Нет UID в ожидании подтверждения.');
    return;
  }

  const lines = rows.map((r, i) =>
    `${i + 1}. UID <code>${r.po_uid}</code> · Telegram <code>${r.tg_user_id}</code>` +
    (r.tg_username ? ' · @' + html(r.tg_username) : '') +
    (r.needs_binding ? ' · Проверь владельца' : '')
  );

  await sendMsg(chatId, `<b>Ожидают подтверждения · ${rows.length}</b>\n\n${lines.join('\n')}`);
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
    ['tg-uid-missing.jpg', pendingText(exampleId), [refreshButton.text, 'Сменить UID', accessButton.text]],
    ['tg-deposit.jpg', pendingText(exampleId,true), ['Проверить депозит', 'Сменить UID']],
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
  await autoApprove(uid,owner);
  return sendMsg(id,'Владелец подтверждён. Доступ зависит от зачисления.');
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
      '/bindlegacy UID TelegramID — привязать старый UID после проверки владельца',
      ...(!partner.enabled() ? ['/approve UID — одобрить заявку', '/reject UID [причина] — отклонить'] : []),
      `/stats — статистика`,
      `/help — эта справка`,
    ].join('\n'));
  } else {
    await sendBanner(chatId, 'tg-help.jpg', [
      '<b>Помощь</b>',
      '',
      'Чтобы получить доступ, пришли UID — номер счёта из профиля Pocket Option. Например: <code>123456789</code>. Пароли и коды из SMS не нужны.',
      '',
      'Уже отправлял UID? Нажми /start — покажу статус или снова пришлю инвайт-код.',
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
    if (!msg || !msg.text || msg.chat.type !== 'private') return;

    const text = msg.text.trim();
    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, ''); // strip @botname

    if (cmd === '/testflow' || cmd === '/diagnostics') {
      if (!Number.isSafeInteger(msg.from.id) || msg.from.id !== msg.chat.id ||
          msg.from.is_bot || !isAdmin(msg.from.id)) return;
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
      case '/approve': return partner.enabled() ? undefined : handleApprove(msg);
      case '/reject':  return partner.enabled() ? undefined : handleReject(msg);
      case '/pending': return handlePending(msg);
      case '/stats':   return handleStats(msg);
      default:
        // Check if it looks like a UID (number or ID+number)
        if (/^(?:u?id\s*[:#-]?\s*)?[0-9][0-9\s.-]*$/i.test(text) || /^(?=.*\d{4})[a-z0-9]{7,9}$/i.test(text)) {
          return handleUidInput(msg);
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

module.exports = { start, stop, processUpdate, partnerPostback: partner.endpoint(autoApprove) };
