const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { getDb } = require('./db');

const SALT_ROUNDS = 10;
const SESSION_TTL_HOURS = 72;

/**
 * Register a new user with invite code
 */
function register(email, password, inviteCode) {
  const db = getDb();

  // Validate invite code
  const code = db.prepare(
    'SELECT id FROM invite_codes WHERE code = ? AND used_by IS NULL'
  ).get(inviteCode);

  if (!code) {
    return { ok: false, error: 'invalid_code' };
  }

  // Check if email already taken
  const existing = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existing) {
    return { ok: false, error: 'email_taken' };
  }

  const hash = bcrypt.hashSync(password, SALT_ROUNDS);

  const insertUser = db.prepare(
    'INSERT INTO users (email, password_hash, invite_code_id) VALUES (?, ?, ?)'
  );
  const markCode = db.prepare(
    'UPDATE invite_codes SET used_by = ?, used_at = datetime("now") WHERE id = ?'
  );

  const tx = db.transaction(() => {
    const { lastInsertRowid: userId } = insertUser.run(email, hash, code.id);
    markCode.run(userId, code.id);
    return userId;
  });

  const userId = tx();
  const token = createSession(userId);

  return { ok: true, userId, token };
}

/**
 * Login with email + password
 */
function login(email, password) {
  const db = getDb();

  const user = db.prepare(
    'SELECT id, password_hash FROM users WHERE email = ?'
  ).get(email);

  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return { ok: false, error: 'invalid_credentials' };
  }

  const token = createSession(user.id);
  return { ok: true, userId: user.id, token };
}

/**
 * Create a session token
 */
function createSession(userId) {
  const db = getDb();
  const token = uuidv4();
  const expiresAt = new Date(Date.now() + SESSION_TTL_HOURS * 3600 * 1000).toISOString();

  db.prepare(
    'INSERT INTO sessions (user_id, token, expires_at) VALUES (?, ?, ?)'
  ).run(userId, token, expiresAt);

  return token;
}

/**
 * Validate session token, return user or null
 */
function validateSession(token) {
  if (!token) return null;
  const db = getDb();

  const session = db.prepare(`
    SELECT s.user_id, u.email, u.is_admin
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token = ? AND s.expires_at > datetime('now')
  `).get(token);

  return session || null;
}

/**
 * Logout — delete session
 */
function logout(token) {
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
}

/**
 * Cleanup expired sessions
 */
function cleanupExpiredSessions() {
  const db = getDb();
  db.prepare('DELETE FROM sessions WHERE expires_at < datetime("now")').run();
}

module.exports = { register, login, validateSession, logout, cleanupExpiredSessions };
