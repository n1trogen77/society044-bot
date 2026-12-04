const crypto = require('crypto');
const { getDb } = require('./db');

/**
 * Generate N invite codes (admin only)
 * Returns array of code strings
 */
function generateCodes(count = 1) {
  const db = getDb();
  const insert = db.prepare('INSERT INTO invite_codes (code) VALUES (?)');
  const codes = [];

  const tx = db.transaction(() => {
    for (let i = 0; i < count; i++) {
      // Format: S044-XXXX-XXXX (readable, 8 hex chars)
      const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
      const code = `S044-${raw.slice(0, 4)}-${raw.slice(4)}`;
      insert.run(code);
      codes.push(code);
    }
  });

  tx();
  return codes;
}

/**
 * List all codes with status
 */
function listCodes() {
  const db = getDb();
  return db.prepare(`
    SELECT
      ic.code,
      ic.created_at,
      ic.used_at,
      u.email AS used_by_email
    FROM invite_codes ic
    LEFT JOIN users u ON u.id = ic.used_by
    ORDER BY ic.created_at DESC
  `).all();
}

/**
 * Check if a code is valid (exists and unused)
 */
function validateCode(code) {
  const db = getDb();
  const row = db.prepare(
    'SELECT id FROM invite_codes WHERE code = ? AND used_by IS NULL'
  ).get(code);
  return !!row;
}

module.exports = { generateCodes, listCodes, validateCode };
