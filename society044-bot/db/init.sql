-- Users
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  invite_code_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  is_admin INTEGER DEFAULT 0,
  FOREIGN KEY (invite_code_id) REFERENCES invite_codes(id)
);

-- Invite codes (one-time use)
CREATE TABLE IF NOT EXISTS invite_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  used_by INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  used_at TEXT,
  FOREIGN KEY (used_by) REFERENCES users(id)
);

-- PO sessions (encrypted SSID storage)
CREATE TABLE IF NOT EXISTS po_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER UNIQUE NOT NULL,
  ssid TEXT NOT NULL,
  cookies TEXT,
  po_uid TEXT,
  po_balance REAL,
  is_demo INTEGER DEFAULT 1,
  connected_at TEXT DEFAULT (datetime('now')),
  last_active TEXT,
  status TEXT DEFAULT 'active',
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- Trade history
CREATE TABLE IF NOT EXISTS trades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  asset TEXT NOT NULL,
  direction TEXT NOT NULL,
  amount REAL NOT NULL,
  expiry INTEGER NOT NULL,
  result TEXT,
  pnl REAL,
  agents TEXT,
  opened_at TEXT DEFAULT (datetime('now')),
  closed_at TEXT,
  FOREIGN KEY (user_id) REFERENCES users(id)
);

-- User sessions (auth tokens)
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  token TEXT UNIQUE NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id)
);
