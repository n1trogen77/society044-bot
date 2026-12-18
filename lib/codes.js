const crypto = require('crypto');
const { pool, query, getAll } = require('./db');

/**
 * Generate N invite codes (admin only)
 * Returns array of code strings
 */
// 31-symbol alphabet without look-alikes (no 0/O, 1/I/L): 8 chars ≈ 40 bits of entropy
// (old hex codes were 32 bits). Same S044-XXXX-XXXX format, so old codes stay valid.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function randomChars(n) {
  let out = '';
  while (out.length < n) {
    const byte = crypto.randomBytes(1)[0];
    if (byte < 248) out += ALPHABET[byte % ALPHABET.length]; // 248 = 8×31 → no modulo bias
  }
  return out;
}

async function insertCode(client) {
  const raw = randomChars(8);
  const code = `S044-${raw.slice(0, 4)}-${raw.slice(4)}`;
  await client.query('INSERT INTO invite_codes (code) VALUES ($1)', [code]);
  return code;
}

async function generateCodes(count = 1) {
  const client = await pool.connect();
  const codes = [];

  try {
    await client.query('BEGIN');

    for (let i = 0; i < count; i++) {
      codes.push(await insertCode(client));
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

module.exports = { insertCode, generateCodes, listCodes, validateCode };
