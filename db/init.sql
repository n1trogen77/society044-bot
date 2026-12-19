CREATE TABLE IF NOT EXISTS invite_codes (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  used_by INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  invite_code_id INTEGER REFERENCES invite_codes(id),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  is_admin BOOLEAN DEFAULT FALSE
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'invite_codes_used_by_fkey'
  ) THEN
    ALTER TABLE invite_codes ADD CONSTRAINT invite_codes_used_by_fkey
      FOREIGN KEY (used_by) REFERENCES users(id);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS po_sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER UNIQUE NOT NULL REFERENCES users(id),
  ssid TEXT NOT NULL,
  cookies TEXT,
  po_uid TEXT,
  po_balance REAL,
  is_demo BOOLEAN DEFAULT TRUE,
  connected_at TIMESTAMPTZ DEFAULT NOW(),
  last_active TIMESTAMPTZ,
  status TEXT DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS trades (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  asset TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount REAL NOT NULL,
  expiry INTEGER NOT NULL,
  result TEXT,
  pnl REAL,
  agents TEXT,
  opened_at TIMESTAMPTZ DEFAULT NOW(),
  closed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  token TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- Telegram approvals and attempts must survive every restart.
CREATE TABLE IF NOT EXISTS partner_requests (
  id SERIAL PRIMARY KEY,
  tg_user_id TEXT UNIQUE NOT NULL,
  tg_username TEXT DEFAULT '',
  po_uid TEXT,
  status TEXT DEFAULT 'none',          -- none, pending, approved, rejected, banned
  invite_code TEXT,
  reject_reason TEXT,
  attempts_today INTEGER DEFAULT 0,
  last_attempt_at TIMESTAMPTZ,
  ban_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_partner_requests_po_uid ON partner_requests(po_uid);
CREATE INDEX IF NOT EXISTS idx_partner_requests_status ON partner_requests(status);

CREATE TABLE IF NOT EXISTS analyses (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  image_size INTEGER,
  media_type TEXT DEFAULT 'image/png',
  pair TEXT,
  timeframe TEXT,
  direction TEXT,
  confidence INTEGER,
  entry_zone TEXT,
  stop_loss TEXT,
  take_profit TEXT,
  indicators JSONB,
  reasoning TEXT,
  model TEXT,
  tokens_used INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Security: session tokens are stored as SHA-256 hex hashes.
-- Migrate legacy plaintext UUID tokens (36 chars) in place; idempotent (hashes are 64 chars).
UPDATE sessions SET token = encode(sha256(convert_to(token, 'UTF8')), 'hex') WHERE length(token) = 36;
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS idx_users_email_lower ON users(lower(email));

-- Email verification + password reset
ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE;
CREATE TABLE IF NOT EXISTS email_codes (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  payload JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_codes_lookup ON email_codes(email, purpose);

-- Keep failed UID checks separate from submitted applications.
ALTER TABLE partner_requests ADD COLUMN IF NOT EXISTS uid_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE partner_requests ADD COLUMN IF NOT EXISTS last_failure_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS partner_link_tags (
  tg_user_id TEXT PRIMARY KEY,
  tag TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS partner_registrations (
  po_uid TEXT PRIMARY KEY,
  tag TEXT NOT NULL REFERENCES partner_link_tags(tag),
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- The client report proves referral membership only, never Telegram ownership or payment.
CREATE TABLE IF NOT EXISTS partner_legacy_referrals (
  po_uid TEXT PRIMARY KEY CHECK (po_uid ~ '^[0-9]{8,9}$')
);
CREATE TABLE IF NOT EXISTS partner_credits (
  po_uid TEXT PRIMARY KEY,
  tag TEXT NOT NULL REFERENCES partner_link_tags(tag),
  largest_usd_cents BIGINT NOT NULL CHECK (largest_usd_cents > 0),
  credited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- A report row alone never proves who controls a Telegram chat. Keep untagged
-- deposits separate and invisible until the owner has been independently checked.
ALTER TABLE partner_legacy_referrals ADD COLUMN IF NOT EXISTS verified_tg_id TEXT UNIQUE REFERENCES partner_link_tags(tg_user_id);
ALTER TABLE partner_legacy_referrals ADD COLUMN IF NOT EXISTS verified_by TEXT;
ALTER TABLE partner_legacy_referrals ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
ALTER TABLE partner_legacy_referrals ADD COLUMN IF NOT EXISTS untagged_cents BIGINT CHECK (untagged_cents > 0);

CREATE OR REPLACE VIEW partner_access_credits AS
SELECT candidate.po_uid, candidate.tag, MAX(candidate.amount) AS largest_usd_cents
FROM (
  SELECT po_uid, tag, largest_usd_cents AS amount FROM partner_credits
  UNION ALL
  SELECT h.po_uid, t.tag, h.untagged_cents
  FROM partner_legacy_referrals h JOIN partner_link_tags t ON t.tg_user_id=h.verified_tg_id
  WHERE h.untagged_cents IS NOT NULL AND h.verified_at IS NOT NULL AND h.verified_by IS NOT NULL
) candidate
LEFT JOIN partner_registrations p ON p.po_uid=candidate.po_uid
LEFT JOIN partner_credits c ON c.po_uid=candidate.po_uid
LEFT JOIN partner_legacy_referrals l ON l.po_uid=candidate.po_uid
LEFT JOIN partner_link_tags owner_tag ON owner_tag.tg_user_id=l.verified_tg_id
WHERE (p.tag IS NULL OR p.tag=candidate.tag)
  AND (c.tag IS NULL OR c.tag=candidate.tag)
  AND (l.verified_tg_id IS NULL OR owner_tag.tag=candidate.tag)
GROUP BY candidate.po_uid,candidate.tag;
