/**
 * Telegram Bot — Partner Verification for Society 044
 *
 * Flow:
 *   1. User sends /start → bot explains how to become a partner
 *   2. User sends PO account ID → bot creates a pending request
 *   3. Admin checks PO partner dashboard, then /approve <id> or /reject <id>
 *   4. On approve → bot generates invite code and sends it to user
 *
 * Env vars:
 *   TELEGRAM_BOT_TOKEN   — from @BotFather
 *   PARTNER_LINK         — your PO affiliate link (shown to users)
 *   MIN_DEPOSIT          — minimum deposit required (shown in instructions)
 */

const https = require('https');
const crypto = require('crypto');
const { query, getOne, getAll } = require('./db');

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const PARTNER_LINK = () => process.env.PARTNER_LINK || 'https://pocket-link.com/your-link';
const MIN_DEPOSIT = () => process.env.MIN_DEPOSIT || '10';
const ADMIN_IDS = () => (process.env.TG_ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

let polling = false;
let pollOffset = 0;
let pollTimer = null;

// ── Telegram API ────────────────────────────────────────────

function api(method, body = {}) {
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

function send(chatId, text, opts = {}) {
  return api('sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'Markdown',
    disable_web_page_preview: true,
    ...opts,
  });
}

// ── Message Handlers ────────────────────────────────────────

function isAdmin(userId) {
  return ADMIN_IDS().includes(String(userId));
}

async function handleStart(msg) {
  const link = PARTNER_LINK();
  const minDep = MIN_DEPOSIT();
  await send(msg.chat.id, [
    `🏛 *SOCIETY 044 — Доступ к боту*`,
    ``,
    `Чтобы получить доступ к торговому терминалу, нужно:`,
    ``,
    `1️⃣ Зарегистрируйся на Pocket Option по нашей партнёрской ссылке:`,
    `${link}`,
    ``,
    `2️⃣ Пополни счёт минимум на *$${minDep}*`,
    ``,
    `3️⃣ Отправь сюда свой *ID аккаунта* Pocket Option`,
    `(найди его в настройках профиля PO — это число, например: \`34569980\`)`,
    ``,
    `После проверки ты получишь invite-код для регистрации на терминале.`,
    ``,
    `Напиши свой PO ID 👇`,
  ].join('\n'));
}

async function handleHelp(msg) {
  if (!isAdmin(msg.from.id)) {
    return handleStart(msg);
  }
  await send(msg.chat.id, [
    `🔧 *Команды админа:*`,
    ``,
    `/pending — заявки на проверку`,
    `/approved — одобренные заявки`,
    `/rejected — отклонённые заявки`,
    `/approve <PO\\_ID> — одобрить и выдать код`,
    `/reject <PO\\_ID> — отклонить заявку`,
    `/stats — статистика`,
  ].join('\n'));
}

async function handlePending(msg) {
  if (!isAdmin(msg.from.id)) return;
  const rows = await getAll(
    `SELECT * FROM partner_requests WHERE status = 'pending' ORDER BY created_at ASC`
  );
  if (!rows.length) {
    return send(msg.chat.id, '✅ Нет заявок на проверку.');
  }
  const lines = rows.map((r, i) => {
    const user = r.telegram_username ? `@${r.telegram_username}` : `tg:${r.telegram_user_id}`;
    const date = new Date(r.created_at).toLocaleDateString('ru-RU');
    return `${i + 1}. PO ID: \`${r.po_account_id}\` — ${user} (${date})`;
  });
  await send(msg.chat.id, `📋 *Заявки (${rows.length}):*\n\n${lines.join('\n')}\n\n/approve <PO\\_ID> или /reject <PO\\_ID>`);
}

async function handleApproved(msg) {
  if (!isAdmin(msg.from.id)) return;
  const rows = await getAll(
    `SELECT * FROM partner_requests WHERE status = 'approved' ORDER BY reviewed_at DESC LIMIT 20`
  );
  if (!rows.length) return send(msg.chat.id, 'Пока нет одобренных.');
  const lines = rows.map(r => {
    const user = r.telegram_username ? `@${r.telegram_username}` : `tg:${r.telegram_user_id}`;
    return `✅ \`${r.po_account_id}\` — ${user} — код: \`${r.invite_code}\``;
  });
  await send(msg.chat.id, `*Одобренные (последние ${rows.length}):*\n\n${lines.join('\n')}`);
}

async function handleRejected(msg) {
  if (!isAdmin(msg.from.id)) return;
  const rows = await getAll(
    `SELECT * FROM partner_requests WHERE status = 'rejected' ORDER BY reviewed_at DESC LIMIT 20`
  );
  if (!rows.length) return send(msg.chat.id, 'Нет отклонённых.');
  const lines = rows.map(r => {
    const user = r.telegram_username ? `@${r.telegram_username}` : `tg:${r.telegram_user_id}`;
    return `❌ \`${r.po_account_id}\` — ${user}`;
  });
  await send(msg.chat.id, `*Отклонённые (последние ${rows.length}):*\n\n${lines.join('\n')}`);
}

async function handleApprove(msg, poId) {
  if (!isAdmin(msg.from.id)) return;
  if (!poId) return send(msg.chat.id, 'Формат: /approve <PO\\_ID>');

  const req = await getOne(
    `SELECT * FROM partner_requests WHERE po_account_id = $1 AND status = 'pending'`,
    [poId]
  );
  if (!req) return send(msg.chat.id, `Заявка с PO ID \`${poId}\` не найдена или уже обработана.`);

  // Generate invite code
  const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
  const code = `S044-${raw.slice(0, 4)}-${raw.slice(4)}`;

  // Insert into invite_codes table
  await query('INSERT INTO invite_codes (code) VALUES ($1)', [code]);

  // Update request
  await query(
    `UPDATE partner_requests SET status = 'approved', invite_code = $1, reviewed_by = $2, reviewed_at = NOW() WHERE id = $3`,
    [code, String(msg.from.id), req.id]
  );

  // Notify user
  await send(req.telegram_user_id, [
    `✅ *Заявка одобрена!*`,
    ``,
    `Твой invite-код для регистрации на терминале SOCIETY 044:`,
    ``,
    `\`${code}\``,
    ``,
    `Перейди на сайт и зарегистрируйся с этим кодом.`,
  ].join('\n'));

  await send(msg.chat.id, `✅ Одобрено. PO ID: \`${poId}\`, код \`${code}\` отправлен пользователю.`);
}

async function handleReject(msg, poId) {
  if (!isAdmin(msg.from.id)) return;
  if (!poId) return send(msg.chat.id, 'Формат: /reject <PO\\_ID>');

  const req = await getOne(
    `SELECT * FROM partner_requests WHERE po_account_id = $1 AND status = 'pending'`,
    [poId]
  );
  if (!req) return send(msg.chat.id, `Заявка с PO ID \`${poId}\` не найдена или уже обработана.`);

  await query(
    `UPDATE partner_requests SET status = 'rejected', reviewed_by = $1, reviewed_at = NOW() WHERE id = $2`,
    [String(msg.from.id), req.id]
  );

  await send(req.telegram_user_id, [
    `❌ *Заявка отклонена*`,
    ``,
    `Твой PO ID \`${poId}\` не найден среди наших партнёров.`,
    ``,
    `Убедись, что ты зарегистрировался по нашей партнёрской ссылке и пополнил счёт.`,
    `Напиши /start для инструкции.`,
  ].join('\n'));

  await send(msg.chat.id, `❌ Отклонено. PO ID: \`${poId}\`, пользователь уведомлён.`);
}

async function handleStats(msg) {
  if (!isAdmin(msg.from.id)) return;
  const stats = await getOne(`
    SELECT
      COUNT(*) FILTER (WHERE status = 'pending') as pending,
      COUNT(*) FILTER (WHERE status = 'approved') as approved,
      COUNT(*) FILTER (WHERE status = 'rejected') as rejected,
      COUNT(*) as total
    FROM partner_requests
  `);
  const usersCount = await getOne('SELECT COUNT(*) as count FROM users');
  await send(msg.chat.id, [
    `📊 *Статистика SOCIETY 044*`,
    ``,
    `Заявки: ${stats.total}`,
    `  ⏳ Ожидают: ${stats.pending}`,
    `  ✅ Одобрены: ${stats.approved}`,
    `  ❌ Отклонены: ${stats.rejected}`,
    ``,
    `Пользователей на терминале: ${usersCount.count}`,
  ].join('\n'));
}

async function handlePoId(msg) {
  const text = msg.text.trim();

  // Validate: PO ID is a number, typically 7-10 digits
  if (!/^\d{5,12}$/.test(text)) {
    return send(msg.chat.id, [
      `Это не похоже на PO ID. ID аккаунта — это число из 7–10 цифр.`,
      `Найди его в настройках профиля Pocket Option.`,
      ``,
      `Напиши /start для инструкции.`,
    ].join('\n'));
  }

  // Check if already submitted
  const existing = await getOne(
    `SELECT * FROM partner_requests WHERE po_account_id = $1 AND status != 'rejected'`,
    [text]
  );

  if (existing) {
    if (existing.status === 'approved') {
      return send(msg.chat.id, [
        `✅ Этот PO ID уже одобрен!`,
        ``,
        `Твой invite-код: \`${existing.invite_code}\``,
        `Используй его для регистрации на терминале.`,
      ].join('\n'));
    }
    return send(msg.chat.id, `⏳ Заявка с PO ID \`${text}\` уже на проверке. Ожидай — мы проверим в ближайшее время.`);
  }

  // Create request
  await query(
    `INSERT INTO partner_requests (telegram_user_id, telegram_username, po_account_id) VALUES ($1, $2, $3)`,
    [msg.from.id, msg.from.username || null, text]
  );

  await send(msg.chat.id, [
    `📨 *Заявка принята!*`,
    ``,
    `PO ID: \`${text}\``,
    ``,
    `Мы проверим, что аккаунт зарегистрирован по нашей партнёрской ссылке и имеет депозит.`,
    `Обычно это занимает до 24 часов.`,
    ``,
    `Ты получишь invite-код сюда, в этот чат. ⏳`,
  ].join('\n'));

  // Notify admins
  const admins = ADMIN_IDS();
  const username = msg.from.username ? `@${msg.from.username}` : `${msg.from.first_name || 'User'}`;
  for (const adminId of admins) {
    await send(adminId, [
      `🆕 *Новая заявка на партнёрство*`,
      ``,
      `PO ID: \`${text}\``,
      `Telegram: ${username} (id: \`${msg.from.id}\`)`,
      ``,
      `/approve ${text} — одобрить`,
      `/reject ${text} — отклонить`,
    ].join('\n'));
  }
}

// ── Message Router ──────────────────────────────────────────

async function processMessage(msg) {
  if (!msg.text) return;
  const text = msg.text.trim();

  try {
    if (text === '/start' || text.startsWith('/start ')) return handleStart(msg);
    if (text === '/help') return handleHelp(msg);
    if (text === '/pending') return handlePending(msg);
    if (text === '/approved') return handleApproved(msg);
    if (text === '/rejected') return handleRejected(msg);
    if (text === '/stats') return handleStats(msg);
    if (text.startsWith('/approve ')) return handleApprove(msg, text.split(' ')[1]);
    if (text.startsWith('/reject ')) return handleReject(msg, text.split(' ')[1]);

    // If it looks like a number — treat as PO ID submission
    if (/^\d+$/.test(text)) return handlePoId(msg);

    // Unknown command or text
    await send(msg.chat.id, 'Отправь свой PO ID (число из профиля Pocket Option) или напиши /start для инструкции.');
  } catch (err) {
    console.error('[TG Bot] Error processing message:', err.message);
  }
}

// ── Long Polling ────────────────────────────────────────────

async function poll() {
  if (!polling) return;
  try {
    const result = await api('getUpdates', {
      offset: pollOffset,
      timeout: 30,
      allowed_updates: ['message'],
    });

    if (result.ok && result.result?.length) {
      for (const update of result.result) {
        pollOffset = update.update_id + 1;
        if (update.message) {
          await processMessage(update.message);
        }
      }
    }
  } catch (err) {
    console.error('[TG Bot] Poll error:', err.message);
    // Wait a bit before retrying on error
    await new Promise(r => setTimeout(r, 3000));
  }

  if (polling) {
    pollTimer = setTimeout(poll, 500);
  }
}

function start() {
  const token = TOKEN();
  if (!token) {
    console.log('[TG Bot] TELEGRAM_BOT_TOKEN not set — bot disabled');
    return;
  }
  const admins = ADMIN_IDS();
  if (!admins.length) {
    console.log('[TG Bot] WARNING: TG_ADMIN_IDS not set — no one can approve requests');
  }
  polling = true;
  console.log('[TG Bot] Starting long polling...');
  console.log('[TG Bot] Admin IDs:', admins.length ? admins.join(', ') : '(none)');
  console.log('[TG Bot] Partner link:', PARTNER_LINK());
  console.log('[TG Bot] Min deposit: $' + MIN_DEPOSIT());
  poll();
}

function stop() {
  polling = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
  console.log('[TG Bot] Stopped');
}

module.exports = { start, stop };
