'use strict';
/**
 * One-time 6-digit email codes (registration + password reset).
 * - stored only as HMAC hashes, single use, 15 min TTL, 5 wrong attempts max
 * - a new code replaces the previous one for the same email+purpose
 * - 60 s cooldown between sends, per-email hourly cap and a global daily cap
 */
const crypto = require('crypto');
const { query, getOne } = require('./db');
const mailer = require('./mailer');
const rl = require('./rate-limit');

const TTL_MIN = 15;
const MAX_ATTEMPTS = 5;
const COOLDOWN_SEC = 60;
const PER_EMAIL_HOURLY = 5;
const GLOBAL_DAILY = () => parseInt(process.env.MAIL_DAILY_LIMIT, 10) || 280;

// Keyed hash: a leaked DB row cannot be brute-forced offline without the secret.
// Without EMAIL_CODE_SECRET a per-process key is used (pending codes die on restart — acceptable).
const SECRET = process.env.EMAIL_CODE_SECRET || crypto.randomBytes(32).toString('hex');
function hashCode(purpose, email, code) {
  return crypto.createHmac('sha256', SECRET).update(`${purpose}:${email}:${code}`).digest('hex');
}

function newCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/**
 * Create a code, store it and email it.
 * Returns { ok:true } or { ok:false, error, retryAfter? }.
 */
async function issue(purpose, email, payload = null) {
  const last = await getOne(
    `SELECT EXTRACT(EPOCH FROM (NOW() - created_at))::int AS age
     FROM email_codes WHERE email = $1 AND purpose = $2 ORDER BY id DESC LIMIT 1`,
    [email, purpose]
  );
  if (last && last.age < COOLDOWN_SEC) {
    return { ok: false, error: 'code_cooldown', retryAfter: COOLDOWN_SEC - last.age };
  }

  const perEmail = rl.hit('mail:' + email, PER_EMAIL_HOURLY, 60 * 60 * 1000);
  if (!perEmail.ok) return { ok: false, error: 'rate_limited', retryAfter: perEmail.retryAfterSec };
  const global = rl.hit('mail:global', GLOBAL_DAILY(), 24 * 60 * 60 * 1000);
  if (!global.ok) {
    rl.forgive('mail:' + email);
    console.error('[Mail] Global daily email cap reached');
    return { ok: false, error: 'mail_unavailable' };
  }

  const code = newCode();
  await query('DELETE FROM email_codes WHERE email = $1 AND purpose = $2', [email, purpose]);
  const { rows: [row] } = await query(
    `INSERT INTO email_codes (email, purpose, code_hash, payload, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + ($5 || ' minutes')::interval) RETURNING id`,
    [email, purpose, hashCode(purpose, email, code), payload ? JSON.stringify(payload) : null, String(TTL_MIN)]
  );

  try {
    await mailer.send({ to: email, ...mailer.codeEmail(purpose, code, TTL_MIN) });
  } catch (err) {
    await query('DELETE FROM email_codes WHERE id = $1', [row.id]);
    rl.forgive('mail:' + email); rl.forgive('mail:global');
    console.error('[Mail] Send failed:', err.message);
    return { ok: false, error: 'mail_unavailable' };
  }
  return { ok: true, ttlMin: TTL_MIN };
}

/**
 * Check a code. Single use: deleted on success, also after MAX_ATTEMPTS wrong tries.
 * Returns { ok:true, payload } or { ok:false, error, attemptsLeft? }.
 */
async function verify(purpose, email, code) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code.trim())) return { ok: false, error: 'code_invalid' };
  const row = await getOne(
    `SELECT id, code_hash, payload, attempts FROM email_codes
     WHERE email = $1 AND purpose = $2 AND expires_at > NOW() ORDER BY id DESC LIMIT 1`,
    [email, purpose]
  );
  if (!row) return { ok: false, error: 'code_expired' };
  if (row.attempts >= MAX_ATTEMPTS) {
    await query('DELETE FROM email_codes WHERE id = $1', [row.id]);
    return { ok: false, error: 'code_expired' };
  }

  const a = Buffer.from(row.code_hash, 'hex');
  const b = Buffer.from(hashCode(purpose, email, code.trim()), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    const attempts = row.attempts + 1;
    if (attempts >= MAX_ATTEMPTS) await query('DELETE FROM email_codes WHERE id = $1', [row.id]);
    else await query('UPDATE email_codes SET attempts = $2 WHERE id = $1', [row.id, attempts]);
    return { ok: false, error: attempts >= MAX_ATTEMPTS ? 'code_expired' : 'code_invalid', attemptsLeft: MAX_ATTEMPTS - attempts };
  }

  await query('DELETE FROM email_codes WHERE id = $1', [row.id]);
  const payload = row.payload == null ? null : (typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload);
  return { ok: true, payload };
}

async function cleanup() {
  await query('DELETE FROM email_codes WHERE expires_at < NOW()');
}

module.exports = { issue, verify, cleanup, TTL_MIN, MAX_ATTEMPTS, COOLDOWN_SEC };
