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

ALTER TABLE invite_codes DROP CONSTRAINT IF EXISTS invite_codes_used_by_fkey;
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
