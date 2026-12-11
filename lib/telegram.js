/**
 * Telegram Bot API — lightweight wrapper using native https.
 * Env vars:
 *   TELEGRAM_BOT_TOKEN  — from @BotFather
 *   TELEGRAM_CHAT_ID    — channel/group/user to notify
 */
const https = require('https');

const TOKEN = () => process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = () => process.env.TELEGRAM_CHAT_ID;

function call(method, body) {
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
      res.on('data', (c) => buf += c);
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

/**
 * Send a signal notification to the configured channel/chat.
 * @param {object} signal — { pair, direction, pct, strategy, rsi, ema9, ema21, adx }
 */
async function sendSignalNotification(signal) {
  const chatId = CHAT_ID();
  if (!chatId) {
    console.log('[Telegram] TELEGRAM_CHAT_ID not set — skipping notification');
    return null;
  }

  const arrow = signal.direction === 'long' ? '🟢 ↑ LONG' : '🔴 ↓ SHORT';
  const bar = '█'.repeat(Math.round(signal.pct / 10)) + '░'.repeat(10 - Math.round(signal.pct / 10));

  const text = [
    `⚡ *SIGNAL — ${signal.pair}*`,
    ``,
    `${arrow}  *${signal.pct}%*`,
    `${bar}`,
    ``,
    `📊 *Индикаторы:*`,
    `  RSI(7): \`${signal.rsi}\``,
    `  EMA 9: \`${signal.ema9}\``,
    `  EMA 21: \`${signal.ema21}\``,
    `  ADX: \`${signal.adx}\``,
    ``,
    `🎯 Стратегия: *${signal.strategy}*`,
    `⏱ Таймфрейм: ${signal.timeframe || 'M1'}`,
    ``,
    `_Society 044 · Engine v5.1_`,
  ].join('\n');

  try {
    const result = await call('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'Markdown',
      disable_web_page_preview: true,
    });

    if (result.ok) {
      console.log(`[Telegram] Signal sent: ${signal.pair} ${signal.direction} ${signal.pct}%`);
    } else {
      console.error('[Telegram] Send failed:', result.description || result.raw);
    }
    return result;
  } catch (err) {
    console.error('[Telegram] Error:', err.message);
    return null;
  }
}

/**
 * Send a plain text message.
 */
async function sendMessage(text, opts = {}) {
  const chatId = opts.chatId || CHAT_ID();
  if (!chatId) return null;
  return call('sendMessage', { chat_id: chatId, text, parse_mode: 'Markdown', ...opts });
}

/**
 * Verify bot token is valid.
 */
async function getMe() {
  return call('getMe', {});
}

module.exports = { sendSignalNotification, sendMessage, getMe };
