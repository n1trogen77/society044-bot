const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { query, getOne } = require('./db');

const SALT_ROUNDS = 12;
const SESSION_TTL_HOURS = 72;
const PASSWORD_MIN = 8;
const PASSWORD_MAX = 128;            // bcrypt only uses the first 72 bytes; also stops huge-payload DoS
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,63}$/;

// Constant-cost dummy hash so a missing user takes as long as a wrong password (no user enumeration by timing)
const DUMMY_HASH = bcrypt.hashSync('s044-timing-equalizer', SALT_ROUNDS);

/** Session tokens are stored only as SHA-256 hashes; a DB leak does not leak usable tokens. */
function hashToken(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function validateCredentials(email, password) {
  if (!EMAIL_RE.test(email) || email.length > 254) return 'invalid_email';
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) return 'password_too_short';
  if (password.length > PASSWORD_MAX) return 'password_too_long';
  return null;
}

/**
 * Register a new user with invite code
 */
async function register(rawEmail, password, inviteCode) {
  const email = normalizeEmail(rawEmail);
  const invalid = validateCredentials(email, password);
  if (invalid) return { ok: false, error: invalid };

  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  const { pool } = require('./db');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [code] } = await client.query(
      'SELECT id FROM invite_codes WHERE code = $1 AND used_by IS NULL FOR UPDATE',
      [String(inviteCode).trim().toUpperCase()]
    );
    if (!code) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'invalid_code' };
    }

    const { rows: [taken] } = await client.query(
      'SELECT 1 FROM users WHERE lower(email) = $1', [email]
    );
    if (taken) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'email_taken' };
    }

    const insertRes = await client.query(
      'INSERT INTO users (email, password_hash, invite_code_id) VALUES ($1, $2, $3) RETURNING id',
      [email, hash, code.id]
    );
    const userId = insertRes.rows[0].id;

    await client.query(
      'UPDATE invite_codes SET used_by = $1, used_at = NOW() WHERE id = $2',
      [userId, code.id]
    );

    const token = await createSession(userId, client);
    await client.query('COMMIT');
    return { ok: true, userId, token };
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.code === '23505' && err.constraint === 'users_email_key') {
      return { ok: false, error: 'email_taken' };
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Login with email + password
 */
async function login(rawEmail, password) {
  const email = normalizeEmail(rawEmail);
  if (typeof password !== 'string' || password.length > PASSWORD_MAX) {
    return { ok: false, error: 'invalid_credentials' };
  }
  const user = await getOne(
    'SELECT id, password_hash FROM users WHERE lower(email) = $1 ORDER BY id LIMIT 1',
    [email]
  );

  const matches = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
  if (!user || !matches) {
    return { ok: false, error: 'invalid_credentials' };
  }

  const token = await createSession(user.id);
  return { ok: true, userId: user.id, token };
}

/**
 * Create a session token (256-bit random). Only its hash is persisted.
 */
async function createSession(userId, client = { query }) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  await client.query(
    'INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, $3)',
    [userId, hashToken(token), expiresAt]
  );

  return token;
}

/**
 * Validate session token, return user or null
 */
async function validateSession(token) {
  if (!token || typeof token !== 'string' || token.length > 200) return null;

  const session = await getOne(`
    SELECT s.user_id, u.email, u.is_admin
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = $1 AND s.expires_at > NOW()
  `, [hashToken(token)]);

  return session || null;
}

/**
 * Logout — delete session
 */
async function logout(token) {
  if (!token) return;
  await query('DELETE FROM sessions WHERE token = $1', [hashToken(token)]);
}

/**
 * Cleanup expired sessions
 */
async function cleanupExpiredSessions() {
  await query('DELETE FROM sessions WHERE expires_at < NOW()');
}

module.exports = {
  register, login, validateSession, logout, cleanupExpiredSessions,
  normalizeEmail, hashToken, PASSWORD_MIN, PASSWORD_MAX,
};
