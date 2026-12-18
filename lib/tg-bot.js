/**
 * Society 044 — Telegram Bot для верификации партнёров Pocket Option.
 *
 * Флоу (по аналогии с Smoke FX):
 *   /start  →  приветствие + кнопка «Хочу в команду»
 *   «Хочу в команду»  →  инструкция + партнёрская ссылка PO
 *   Пользователь отправляет PO UID (число)  →  заявка сохраняется
 *   Админ проверяет в PO-партнёрке вручную  →  /approve <uid>  или  /reject <uid>
 *   При одобрении бот генерирует invite-код S044-XXXX-XXXX и отправляет юзеру.
 *
 * Env vars:
 *   TELEGRAM_BOT_TOKEN   — токен от @BotFather
 *   TG_ADMIN_IDS         — через запятую Telegram user IDs админов
 *   PARTNER_LINK         — реферальная ссылка PO (по умолчанию https://po.trade)
 *   PARTNER_LINK_RU      — ссылка для жителей России (опционально)
 *   MIN_DEPOSIT          — мин. депозит в $ (по умолчанию 20)
 *   TG_BOT_USERNAME      — username бота без @ (для ссылок на фронте)
 */

const https = require('https');
const { pool, query, getOne, getAll } = require('./db');
const codes = require('./codes');

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
function registrationUrl() {
  const url = new URL(process.env.TERMINAL_URL || 'https://society044-bot-production.up.railway.app');
  if (url.protocol !== 'https:' || url.username || url.password) throw Error('Invalid TERMINAL_URL');
  url.hash = '/register';
  return url.href.replaceAll('&','&amp;');
}
const ADMIN_IDS = () => (process.env.TG_ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);
const PARTNER_LINK = () => process.env.PARTNER_LINK || 'https://po.trade';
const PARTNER_LINK_RU = () => process.env.PARTNER_LINK_RU || '';
const MIN_DEPOSIT = () => parseInt(process.env.MIN_DEPOSIT) || 20;
const MAX_ATTEMPTS = 3;      // попыток ввода UID в день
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
  return getOne("SELECT * FROM partner_requests WHERE po_uid = $1 AND status <> 'none' ORDER BY (status = 'approved') DESC, id LIMIT 1", [String(poUid)]);
}

async function upsertRequest(tgUserId, tgUsername, poUid) {
  return query(`
    INSERT INTO partner_requests (tg_user_id, tg_username, po_uid, status, attempts_today, last_attempt_at)
    VALUES ($1, $2, $3, 'pending', 1, NOW())
    ON CONFLICT (tg_user_id) DO UPDATE SET
      po_uid = EXCLUDED.po_uid,
      tg_username = EXCLUDED.tg_username,
      status = 'pending',
      attempts_today = partner_requests.attempts_today + 1,
      last_attempt_at = NOW(),
      updated_at = NOW()
  `, [String(tgUserId), tgUsername || '', String(poUid)]);
}

async function resetDailyAttempts(tgUserId) {
  await query(`
    UPDATE partner_requests
    SET attempts_today = 0
    WHERE tg_user_id = $1
      AND last_attempt_at < NOW() - INTERVAL '24 hours'
  `, [String(tgUserId)]);
}

async function banUser(tgUserId) {
  await query(`
    UPDATE partner_requests
    SET status = 'banned', ban_until = NOW() + INTERVAL '${BAN_HOURS} hours', updated_at = NOW()
    WHERE tg_user_id = $1
  `, [String(tgUserId)]);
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

async function rejectRequest(request, reason = '') {
  const updated=await query(`
    UPDATE partner_requests
    SET status = 'rejected', reject_reason = $1, updated_at = NOW()
    WHERE id = $2 AND po_uid = $3 AND status = 'pending'
    RETURNING id
  `, [reason, request.id, request.po_uid]);
  return updated.rows.length===1;
}

// ── Message handlers ─────────────────────────────────────

async function handleStart(msg) {
  const chatId = msg.chat.id;
  const name = msg.from.first_name || 'Трейдер';

  const text = [
    `<b>🤖 SOCIETY 044 — ЧАТ-БОТ</b>`,
    ``,
    `Привет, ${name} 👋`,
    ``,
    `Получай бесплатный доступ к торговым сигналам и AI-аналитике от Society 044`,
    ``,
    `Чтобы получить полный доступ к терминалу и торговым сигналам — активируй бота 👇`,
  ].join('\n');

  await sendWithButtons(chatId, text, [
    [{ text: '🚀 Хочу в команду', callback_data: 'join_team' }],
  ]);
}

async function handleJoinTeam(chatId, callbackId) {
  await answerCallback(callbackId);

  const minDep = MIN_DEPOSIT();
  const partnerLink = PARTNER_LINK();
  const partnerLinkRu = PARTNER_LINK_RU();

  const lines = [
    `<b>Как получить доступ к Society 044:</b>`,
    ``,
    `1️⃣ <b>Зарегистрируйся</b> у брокера по нашей партнёрской ссылке`,
    `2️⃣ <b>Пополни</b> торговый счёт от <b>${minDep}.00$</b>`,
    `3️⃣ <b>Отправь</b> свой ID от Pocket Option сюда в бот`,
    ``,
    `После проверки ты получишь invite-код для доступа к терминалу 🔑`,
    ``,
    `<b>Перейди по ссылке для регистрации:</b>`,
  ];

  const buttons = [];
  if (partnerLinkRu) {
    buttons.push([{ text: '🇷🇺 Регистрация для России', url: partnerLinkRu }]);
    buttons.push([{ text: '🌍 Регистрация для других стран', url: partnerLink }]);
  } else {
    buttons.push([{ text: '📝 Зарегистрироваться у брокера', url: partnerLink }]);
  }

  await sendWithButtons(chatId, lines.join('\n'), buttons);

  // Follow up with UID instructions
  setTimeout(async () => {
    const uidText = [
      `<b>Как найти свой ID:</b>`,
      ``,
      `1. Нажми на иконку торгового профиля`,
      `2. Скопируй номер аккаунта (ID)`,
      `3. Отправь его сюда сообщением`,
      ``,
      `Пример: <code>78788</code> или <code>ID78788</code>`,
      ``,
      `✏️ Отправь свой ID и мы проверим, что ты наш партнёр`,
    ].join('\n');
    await sendMsg(chatId, uidText);
  }, 1500);
}

async function handleUidInput(msg) {
  const chatId = msg.chat.id;
  const tgUserId = msg.from.id;
  const tgUsername = msg.from.username || '';
  const rawText = (msg.text || '').trim();

  // Extract UID: accept "78788" or "ID78788" or "id78788"
  const uidMatch = rawText.match(/^(?:id)?(\d{4,10})$/i);
  if (!uidMatch) {
    // Not a valid UID format
    const helpText = [
      `🤔 <b>Видимо, ты отправил что-то не то</b>`,
      ``,
      `Тебе нужно отправить именно <b>номер ID</b> с платформы брокера`,
      ``,
      `После регистрации в твоём профиле отображается личный номер аккаунта ⚙️`,
      ``,
      `<b>Что нужно сделать:</b>`,
      ``,
      `1. Нажать на иконку торгового профиля`,
      `2. Отправить номер своего аккаунта сюда сообщением`,
      `3. Пример сообщения: <code>78788</code> либо <code>ID78788</code>`,
      ``,
      `✏️ Отправь сообщение со своим ID`,
    ].join('\n');
    await sendMsg(chatId, helpText);
    return;
  }

  const poUid = uidMatch[1];

  // Reset daily attempts if >24h passed
  await resetDailyAttempts(tgUserId);

  // Check existing request
  const existing = await getRequest(tgUserId);

  // Check ban
  if (existing && existing.status === 'banned') {
    if (existing.ban_until && new Date(existing.ban_until) > new Date()) {
      const text = [
        `🔒 <b>Доступ временно приостановлен</b>`,
        ``,
        `Ты исчерпал дневной лимит попыток 🚫`,
        ``,
        `Блокировка снимается автоматически через 24 часа.`,
        `Возвращайся позже и попробуй снова.`,
      ].join('\n');
      await sendMsg(chatId, text);
      return;
    }
    // Ban expired, reset
    await query(`
      UPDATE partner_requests
      SET status = 'none', attempts_today = 0, ban_until = NULL, updated_at = NOW()
      WHERE tg_user_id = $1
    `, [String(tgUserId)]);
  }

  // Check if already approved
  if (existing && existing.status === 'approved' && existing.invite_code) {
    const text = [
      `✅ <b>Ты уже верифицирован!</b>`,
      ``,
      `Твой invite-код: <code>${existing.invite_code}</code>`,
      ``,
      `Регистрация в Society 044: ${registrationUrl()}`,
    ].join('\n');
    await sendMsg(chatId, text);
    return;
  }

  // Check if UID already taken by another user
  const uidTaken = await getRequestByUid(poUid);
  if (uidTaken && String(uidTaken.tg_user_id) !== String(tgUserId)) {
    const attemptsLeft = existing ? Math.max(0, MAX_ATTEMPTS - (existing.attempts_today || 0) - 1) : MAX_ATTEMPTS - 1;

    // Increment attempts
    if (existing) {
      await query(`
        UPDATE partner_requests
        SET attempts_today = attempts_today + 1, last_attempt_at = NOW(), updated_at = NOW()
        WHERE tg_user_id = $1
      `, [String(tgUserId)]);
    } else {
      await query(`
        INSERT INTO partner_requests (tg_user_id, tg_username, po_uid, status, attempts_today, last_attempt_at)
        VALUES ($1, $2, NULL, 'none', 1, NOW())
      `, [String(tgUserId), tgUsername]);
    }

    if (attemptsLeft <= 0) {
      await banUser(tgUserId);
      const banText = [
        `🔒 <b>Доступ временно приостановлен</b>`,
        ``,
        `Ты исчерпал дневной лимит попыток 🚫`,
        ``,
        `Блокировка снимается автоматически через 24 часа.`,
      ].join('\n');
      await sendMsg(chatId, banText);
      return;
    }

    const takenText = [
      `⚠️ <b>Этот UID уже зарегистрирован!</b>`,
      ``,
      `Номер <b>${poUid}</b> уже привязан к другому участнику.`,
      `Один торговый аккаунт — один участник ⚙️`,
      ``,
      `⚠️ Осталось попыток: <b>${attemptsLeft}</b>`,
      ``,
      `<b>Что нужно сделать:</b>`,
      ``,
      `1. Открой свой аккаунт у брокера`,
      `2. Нажми на иконку торгового профиля и скопируй номер`,
      `3. Отправь его сюда`,
      ``,
      `✏️ Отправь свой ID`,
    ].join('\n');
    await sendMsg(chatId, takenText);
    return;
  }

  // Check attempts limit
  if (existing && existing.attempts_today >= MAX_ATTEMPTS) {
    await banUser(tgUserId);
    const banText = [
      `🔒 <b>Доступ временно приостановлен</b>`,
      ``,
      `Ты исчерпал дневной лимит попыток 🚫`,
      ``,
      `Блокировка снимается автоматически через 24 часа.`,
    ].join('\n');
    await sendMsg(chatId, banText);
    return;
  }

  // Check if already pending with same UID
  if (existing && existing.status === 'pending' && existing.po_uid === poUid) {
    const text = [
      `⏳ <b>Заявка уже на проверке</b>`,
      ``,
      `Твой UID <b>${poUid}</b> отправлен на проверку.`,
      `Ожидай — мы проверим и отправим invite-код сюда 🔑`,
    ].join('\n');
    await sendMsg(chatId, text);
    return;
  }

  // Save/update request
  await upsertRequest(tgUserId, tgUsername, poUid);

  // Notify user
  const userText = [
    `✅ <b>Заявка принята!</b>`,
    ``,
    `Твой UID: <b>${poUid}</b>`,
    ``,
    `Мы проверим, что ты зарегистрирован по нашей партнёрской ссылке и пополнил счёт от <b>${MIN_DEPOSIT()}.00$</b>`,
    ``,
    `После проверки ты получишь invite-код прямо сюда в бот 🔑`,
    ``,
    `⏳ Обычно проверка занимает до 24 часов`,
  ].join('\n');
  await sendMsg(chatId, userText);

  // Notify admins
  const adminText = [
    `📋 <b>Новая заявка на верификацию</b>`,
    ``,
    `👤 ${msg.from.first_name || ''} ${msg.from.last_name || ''}`.trim(),
    tgUsername ? `🔗 @${tgUsername}` : `🆔 TG ID: ${tgUserId}`,
    `📊 PO UID: <code>${poUid}</code>`,
    ``,
    `Проверь в партнёрской панели PO и используй:`,
    `<code>/approve ${poUid}</code> — одобрить`,
    `<code>/reject ${poUid}</code> — отклонить`,
  ].join('\n');

  for (const adminId of ADMIN_IDS()) {
    try { await sendMsg(adminId, adminText); } catch (e) {
      console.error(`[TG Bot] Failed to notify admin ${adminId}:`, e.message);
    }
  }
}

async function handleApprove(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, '⛔ Команда доступна только администратору');
    return;
  }

  const args = (msg.text || '').split(/\s+/);
  const poUid = args[1];
  if (!poUid) {
    await sendMsg(chatId, 'Использование: <code>/approve UID</code>');
    return;
  }

  const req = await getRequestByUid(poUid);
  if (!req) {
    await sendMsg(chatId, `❌ Заявка с UID <b>${poUid}</b> не найдена`);
    return;
  }

  if (req.status === 'approved') {
    await sendMsg(chatId, `UID <b>${poUid}</b> уже одобрен. Код: <code>${req.invite_code}</code>`);
    return;
  }

  const url = registrationUrl();
  const code = await approveRequest(req);
  if (!code) return sendMsg(chatId, 'Заявка уже обработана или изменена.');

  // Notify user
  const userText = [
    `🎉 <b>Поздравляем! Ты в команде Society 044!</b>`,
    ``,
    `Твоя заявка одобрена ✅`,
    ``,
    `Вот твой invite-код:`,
    `<code>${code}</code>`,
    ``,
    `Используй его для регистрации на терминале:`,
    `🔗 ${url}`,
    ``,
    `Добро пожаловать! 🚀`,
  ].join('\n');

  try {
    const sent = await sendMsg(req.tg_user_id, userText);
    if (!sent.ok) throw Error('delivery_failed');
  } catch {
    return sendMsg(chatId, `⚠️ UID ${poUid} одобрен. Telegram не доставил код. Пользователь может повторно отправить свой UID боту.`);
  }
  await sendMsg(chatId, `✅ UID <b>${poUid}</b> одобрен!\nInvite-код: <code>${code}</code>\nОтправлен пользователю.`);
}

async function handleReject(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, '⛔ Команда доступна только администратору');
    return;
  }

  const args = (msg.text || '').split(/\s+/);
  const poUid = args[1];
  const reason = args.slice(2).join(' ') || 'Не подтверждено';
  if (!poUid) {
    await sendMsg(chatId, 'Использование: <code>/reject UID [причина]</code>');
    return;
  }

  const req = await getRequestByUid(poUid);
  if (!req) {
    await sendMsg(chatId, `❌ Заявка с UID <b>${poUid}</b> не найдена`);
    return;
  }

  if (!await rejectRequest(req, reason)) return sendMsg(chatId,'Заявка уже обработана или изменена.');
  await sendMsg(chatId, `❌ UID <b>${poUid}</b> отклонён. Причина: ${reason}`);

  // Notify user
  const userText = [
    `❌ <b>Заявка отклонена</b>`,
    ``,
    `Мы не смогли подтвердить, что аккаунт <b>${poUid}</b> зарегистрирован по нашей партнёрской ссылке.`,
    ``,
    reason !== 'Не подтверждено' ? `Причина: ${reason}\n` : '',
    `<b>Что делать:</b>`,
    `1. Убедись, что ты зарегистрировался именно по нашей ссылке`,
    `2. Пополни счёт от ${MIN_DEPOSIT()}.00$`,
    `3. Отправь правильный UID ещё раз`,
  ].join('\n');

  try {
    await sendMsg(req.tg_user_id, userText);
  } catch (e) {}
}

async function handlePending(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, '⛔ Команда доступна только администратору');
    return;
  }

  const rows = await getAll(
    "SELECT * FROM partner_requests WHERE status = 'pending' ORDER BY updated_at DESC LIMIT 20"
  );

  if (!rows.length) {
    await sendMsg(chatId, '📋 Нет ожидающих заявок');
    return;
  }

  const lines = rows.map((r, i) =>
    `${i + 1}. UID: <code>${r.po_uid}</code> · ${r.tg_username ? '@' + r.tg_username : 'ID:' + r.tg_user_id} · ${new Date(r.updated_at).toLocaleDateString('ru')}`
  );

  await sendMsg(chatId, `📋 <b>Ожидающие заявки (${rows.length}):</b>\n\n${lines.join('\n')}`);
}

async function handleStats(msg) {
  const chatId = msg.chat.id;
  if (!isAdmin(msg.from.id)) {
    await sendMsg(chatId, '⛔ Команда доступна только администратору');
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
    `📊 <b>Статистика заявок:</b>`,
    ``,
    `Всего: ${stats.total}`,
    `⏳ Ожидают: ${stats.pending}`,
    `✅ Одобрены: ${stats.approved}`,
    `❌ Отклонены: ${stats.rejected}`,
    `🔒 В бане: ${stats.banned}`,
  ].join('\n'));
}

async function handleHelp(msg) {
  const chatId = msg.chat.id;

  if (isAdmin(msg.from.id)) {
    await sendMsg(chatId, [
      `<b>Команды администратора:</b>`,
      ``,
      `/pending — ожидающие заявки`,
      `/approve UID — одобрить заявку`,
      `/reject UID [причина] — отклонить`,
      `/stats — статистика`,
      `/help — эта справка`,
    ].join('\n'));
  } else {
    await sendMsg(chatId, [
      `<b>Society 044 — Бот верификации</b>`,
      ``,
      `/start — начать заново`,
      `/help — справка`,
      ``,
      `Просто отправь свой PO ID чтобы подать заявку`,
    ].join('\n'));
  }
}

// ── Long polling ─────────────────────────────────────────

async function processUpdate(upd) {
  try {
    // Callback query (button press)
    if (upd.callback_query) {
      const cb = upd.callback_query;
      const data = cb.data;
      const chatId = cb.message?.chat?.id;
      if (!chatId) return;

      if (data === 'join_team') {
        await handleJoinTeam(chatId, cb.id);
      } else if (data === 'unban') {
        await answerCallback(cb.id, 'Блокировка снимается автоматически через 24 часа');
      } else {
        await answerCallback(cb.id);
      }
      return;
    }

    // Text message
    const msg = upd.message;
    if (!msg || !msg.text) return;

    const text = msg.text.trim();
    const cmd = text.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, ''); // strip @botname

    switch (cmd) {
      case '/start':   return handleStart(msg);
      case '/help':    return handleHelp(msg);
      case '/approve': return handleApprove(msg);
      case '/reject':  return handleReject(msg);
      case '/pending': return handlePending(msg);
      case '/stats':   return handleStats(msg);
      default:
        // Check if it looks like a UID (number or ID+number)
        if (/^(?:id)?\d{3,10}$/i.test(text)) {
          return handleUidInput(msg);
        }
        // Unknown text — show hint
        if (!text.startsWith('/')) {
          await sendMsg(msg.chat.id,
            `Отправь свой PO ID числом (например <code>78788</code>) или нажми /start`
          );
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
      { command: 'start', description: 'Начать / перезапустить бота' },
      { command: 'help', description: 'Справка' },
    ],
  }).catch(() => {});

  poll();
}

function stop() {
  polling = false;
  if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  console.log('[TG Bot] Stopped');
}

module.exports = { start, stop, processUpdate };
