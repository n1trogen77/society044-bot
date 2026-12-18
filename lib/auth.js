const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { query, getOne } = require('./db');

const SALT_ROUNDS = 10;
const SESSION_TTL_HOURS = 72;

/**
 * Register a new user with invite code
 */
async function register(email, password, inviteCode) {
  const hash = await bcrypt.hash(password, SALT_ROUNDS);
  const { pool } = require('./db');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows: [code] } = await client.query(
      'SELECT id FROM invite_codes WHERE code = $1 AND used_by IS NULL FOR UPDATE',
      [inviteCode.trim().toUpperCase()]
    );
    if (!code) {
      await client.query('ROLLBACK');
      return { ok: false, error: 'invalid_code' };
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
async function login(email, password) {
  const user = await getOne(
    'SELECT id, password_hash FROM users WHERE email = $1',
    [email]
  );

  if (!user || !(await bcrypt.compare(password, user.password_hash))) {
    return { ok: false, error: 'invalid_credentials' };
  }

  const token = await createSession(user.id);
  return { ok: true, userId: user.id, token };
}

/**
 * Create a session token
 */
async function createSession(userId, client = { query }) {
  const token = uuidv4();
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  await client.query(
    'INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, $3)',
    [userId, token, expiresAt]
  );

  return token;
}

/**
 * Validate session token, return user or null
 */
async function validateSession(token) {
  if (!token) return null;

  const session = await getOne(`
    SELECT s.user_id, u.email, u.is_admin
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = $1 AND s.expires_at > NOW()
  `, [token]);

  return session || null;
}

/**
 * Logout — delete session
 */
async function logout(token) {
  await query('DELETE FROM sessions WHERE token = $1', [token]);
}

/**
 * Cleanup expired sessions
 */
async function cleanupExpiredSessions() {
  await query('DELETE FROM sessions WHERE expires_at < NOW()');
}

module.exports = { register, login, validateSession, logout, cleanupExpiredSessions };
