'use strict';
/**
 * Transactional email via HTTP API (no extra dependencies).
 *   RESEND_API_KEY  → Resend   (needs your own verified domain)
 *   BREVO_API_KEY   → Brevo    (works with a verified single sender address)
 *   MAIL_FROM       → "Society 044 <no-reply@yourdomain.com>"
 * If no key is set, email features are disabled and the site keeps working without them.
 */
const https = require('https');

function provider() {
  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.BREVO_API_KEY) return 'brevo';
  return null;
}

function enabled() {
  return !!provider() && !!process.env.MAIL_FROM;
}

function parseFrom(raw) {
  const m = String(raw || '').match(/^\s*(.*?)\s*<\s*([^>]+)\s*>\s*$/);
  return m ? { name: m[1] || 'Society 044', email: m[2] } : { name: 'Society 044', email: String(raw || '').trim() };
}

function post(hostname, path, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request({
      hostname, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers },
    }, res => {
      let out = '';
      res.on('data', c => { out += c; });
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 200 && status < 300) return resolve(out);
        reject(new Error(`mail_http_${status}: ${String(out).slice(0, 200)}`));
      });
    });
    req.setTimeout(15000, () => req.destroy(new Error('mail_timeout')));
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function send({ to, subject, html, text }) {
  const p = provider();
  if (!p || !process.env.MAIL_FROM) throw new Error('mail_disabled');
  const from = parseFrom(process.env.MAIL_FROM);

  if (p === 'resend') {
    await post('api.resend.com', '/emails',
      { Authorization: 'Bearer ' + process.env.RESEND_API_KEY },
      { from: `${from.name} <${from.email}>`, to: [to], subject, html, text });
  } else {
    await post('api.brevo.com', '/v3/smtp/email',
      { 'api-key': process.env.BREVO_API_KEY, accept: 'application/json' },
      { sender: from, to: [{ email: to }], subject, htmlContent: html, textContent: text });
  }
}

/* ── Templates ─────────────────────────────────────────── */

const COPY = {
  register: {
    subject: code => `${code} — код подтверждения Society 044`,
    title: 'Подтвердите email',
    lead: 'Введите этот код на сайте, чтобы завершить регистрацию.',
  },
  reset: {
    subject: code => `${code} — код для смены пароля Society 044`,
    title: 'Смена пароля',
    lead: 'Кто-то (надеемся, вы) запросил смену пароля. Введите этот код на сайте.',
  },
};

function codeEmail(purpose, code, ttlMin) {
  const c = COPY[purpose];
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#0a0a0b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0b;padding:36px 14px">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#121214;border:1px solid #232327;border-radius:14px">
<tr><td style="padding:30px 30px 8px;font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:bold;letter-spacing:2px;color:#f5f5f7">SOCIETY <span style="color:#6e6e73">044</span></td></tr>
<tr><td style="padding:14px 30px 0;font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:bold;color:#f5f5f7">${c.title}</td></tr>
<tr><td style="padding:10px 30px 22px;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:22px;color:#a1a1a6">${c.lead}</td></tr>
<tr><td style="padding:0 30px"><div style="background:#1b1b1f;border:1px solid #2c2c31;border-radius:10px;padding:18px 0;text-align:center;font-family:'Courier New',monospace;font-size:34px;font-weight:bold;letter-spacing:10px;color:#ffffff">${code}</div></td></tr>
<tr><td style="padding:18px 30px 30px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:20px;color:#6e6e73">Код действует ${ttlMin} минут и сработает один раз. Если вы ничего не запрашивали — просто проигнорируйте письмо, с аккаунтом ничего не произойдёт.</td></tr>
</table>
<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#48484d;padding-top:16px">Society 044 · AI Trading Terminal</div>
</td></tr></table></body></html>`;
  const text = `SOCIETY 044\n\n${c.title}\n${c.lead}\n\nКод: ${code}\n\nКод действует ${ttlMin} минут и сработает один раз. Если вы ничего не запрашивали — проигнорируйте письмо.`;
  return { subject: c.subject(code), html, text };
}

module.exports = { enabled, provider, send, codeEmail };
