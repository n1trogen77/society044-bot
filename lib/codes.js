const crypto = require('crypto');
const { pool, query, getAll } = require('./db');

/**
 * Generate N invite codes (admin only)
 * Returns array of code strings
 */
async function generateCodes(count = 1) {
  const client = await pool.connect();
  const codes = [];

  try {
    await client.query('BEGIN');

    for (let i = 0; i < count; i++) {
      // Format: S044-XXXX-XXXX (readable, 8 hex chars)
      const raw = crypto.randomBytes(4).toString('hex').toUpperCase();
      const code = `S044-${raw.slice(0, 4)}-${raw.slice(4)}`;
      await client.query('INSERT INTO invite_codes (code) VALUES ($1)', [code]);
      codes.push(code);
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }

  return codes;
}

/**
 * List all codes with status
 */
async function listCodes() {
  return getAll(`
    SELECT
      ic.code,
      ic.created_at,
      ic.used_at,
      u.email AS used_by_email
    FROM invite_codes ic
    LEFT JOIN users u ON u.id = ic.used_by
    ORDER BY ic.created_at DESC
  `);
}

/**
 * Check if a code is valid (exists and unused)
 */
async function validateCode(code) {
  const { getOne } = require('./db');
  const row = await getOne(
    'SELECT id FROM invite_codes WHERE code = $1 AND used_by IS NULL',
    [code]
  );
  return !!row;
}

module.exports = { generateCodes, listCodes, validateCode };
