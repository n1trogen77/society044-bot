require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const cookieParser = require('cookie-parser');
const path = require('path');

const { getDb } = require('./lib/db');
const auth = require('./lib/auth');
const codes = require('./lib/codes');
const poBridge = require('./lib/po-bridge');
const trading = require('./lib/trading');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
const SESSION_COOKIE = 's044_token';

// ── Middleware ────────────────────────────────────────────
app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// Auth middleware — attaches req.user if valid session
function withAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || req.cookies[SESSION_COOKIE] || req.headers['x-token'];
  const user = auth.validateSession(token);
  req.user = user;
  next();
}

// Require auth
function requireAuth(req, res, next) {
  withAuth(req, res, () => {
    if (!req.user) return res.status(401).json({ error: 'unauthorized' });
    next();
  });
}

// Require admin key (for code generation)
function requireAdmin(req, res, next) {
  const key = req.headers['x-admin-key'] || req.query.admin_key;
  if (key !== ADMIN_KEY) return res.status(403).json({ error: 'forbidden' });
  next();
}

// ── Auth Routes ──────────────────────────────────────────

app.post('/api/register', (req, res) => {
  const { email, password, inviteCode } = req.body;

  if (!email || !password || !inviteCode) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'password_too_short' });
  }

  const result = auth.register(email, password, inviteCode);

  if (!result.ok) {
    const statusMap = { invalid_code: 400, email_taken: 409 };
    return res.status(statusMap[result.error] || 400).json({ error: result.error });
  }

  res.json({ ok: true, userId: result.userId, token: result.token });
});

app.post('/api/login', (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  const result = auth.login(email, password);

  if (!result.ok) {
    return res.status(401).json({ error: result.error });
  }

  res.json({ ok: true, userId: result.userId, token: result.token });
});

app.post('/api/logout', requireAuth, (req, res) => {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || req.cookies[SESSION_COOKIE] || req.headers['x-token'];
  auth.logout(token);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  try {
    const poSession = poBridge.getStoredSession(req.user.user_id);
    res.json({
      userId: req.user.user_id,
      email: req.user.email,
      isAdmin: !!req.user.is_admin,
      poConnected: !!poSession,
      poIsDemo: poSession?.is_demo,
    });
  } catch (err) {
    console.error('GET /api/me error:', err.message);
    res.json({
      userId: req.user.user_id,
      email: req.user.email,
      isAdmin: !!req.user.is_admin,
      poConnected: false,
    });
  }
});

// ── Invite Codes (admin) ─────────────────────────────────

app.post('/api/codes/generate', requireAdmin, (req, res) => {
  const count = Math.min(req.body.count || 1, 50);
  const newCodes = codes.generateCodes(count);
  res.json({ ok: true, codes: newCodes });
});

app.get('/api/codes', requireAdmin, (req, res) => {
  const allCodes = codes.listCodes();
  res.json({ codes: allCodes });
});

app.get('/api/codes/validate/:code', (req, res) => {
  const valid = codes.validateCode(req.params.code);
  res.json({ valid });
});

// ── PO Bridge Routes ─────────────────────────────────────

app.post('/api/po/start-login', requireAuth, async (req, res) => {
  try {
    const result = await poBridge.startLogin(req.user.user_id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'bridge_error', message: err.message });
  }
});

app.post('/api/po/submit-credentials', requireAuth, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  try {
    const result = await poBridge.submitCredentials(req.user.user_id, email, password);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'bridge_error', message: err.message });
  }
});

app.post('/api/po/extract-ssid', requireAuth, async (req, res) => {
  try {
    const result = await poBridge.extractSSID(req.user.user_id);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'bridge_error', message: err.message });
  }
});

app.get('/api/po/status', requireAuth, (req, res) => {
  const session = poBridge.getStoredSession(req.user.user_id);
  if (!session) {
    return res.json({ connected: false });
  }
  res.json({
    connected: true,
    isDemo: !!session.is_demo,
    lastActive: session.last_active,
    status: session.status,
  });
});

app.post('/api/po/disconnect', requireAuth, async (req, res) => {
  await poBridge.closeBridge(req.user.user_id);
  const db = getDb();
  db.prepare('UPDATE po_sessions SET status = "disconnected" WHERE user_id = ?')
    .run(req.user.user_id);
  res.json({ ok: true });
});

// ── Trading Routes ───────────────────────────────────────

app.post('/api/trade/open', requireAuth, async (req, res) => {
  const { asset, amount, direction, expiry } = req.body;
  if (!asset || !amount || !direction || !expiry) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  try {
    const session = await trading.getOrCreateSession(req.user.user_id);
    if (!session) {
      return res.status(400).json({ error: 'no_po_session', message: 'Connect PO account first' });
    }
    const result = session.openTrade({ asset, amount, direction, expiry });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: 'trade_error', message: err.message });
  }
});

app.get('/api/trade/history', requireAuth, (req, res) => {
  const db = getDb();
  const limit = Math.min(parseInt(req.query.limit) || 50, 200);
  const trades = db.prepare(`
    SELECT * FROM trades
    WHERE user_id = ?
    ORDER BY opened_at DESC
    LIMIT ?
  `).all(req.user.user_id, limit);
  res.json({ trades });
});

app.get('/api/trade/stats', requireAuth, (req, res) => {
  const db = getDb();
  const stats = db.prepare(`
    SELECT
      COUNT(*) as total,
      SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END) as losses,
      SUM(CASE WHEN result = 'tie' THEN 1 ELSE 0 END) as ties,
      COALESCE(SUM(pnl), 0) as totalPnl
    FROM trades
    WHERE user_id = ?
  `).get(req.user.user_id);
  res.json(stats);
});

// ── WebSocket (live trading feed) ────────────────────────

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', (ws, req) => {
  // Extract token from query string
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');
  const user = auth.validateSession(token);

  if (!user) {
    ws.send(JSON.stringify({ type: 'error', error: 'unauthorized' }));
    ws.close();
    return;
  }

  // Attach to trading session
  const session = trading.getSession(user.user_id);
  if (session) {
    session.addListener(ws);
  } else {
    ws.send(JSON.stringify({ type: 'no_session', message: 'Connect PO account first' }));
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);

      switch (msg.type) {
        case 'subscribe':
          if (session) session.subscribeAsset(msg.asset);
          break;

        case 'trade':
          if (session) {
            const result = session.openTrade(msg);
            ws.send(JSON.stringify({ type: 'trade_result', ...result }));
          }
          break;
      }
    } catch (e) {}
  });
});

// ── SPA fallback ─────────────────────────────────────────
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ── Startup ──────────────────────────────────────────────
getDb(); // Init database

// Cleanup expired sessions every hour
setInterval(() => auth.cleanupExpiredSessions(), 3600 * 1000);

server.listen(PORT, () => {
  console.log(`Society 044 Bot running on http://localhost:${PORT}`);
});

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('Shutting down...');
  await poBridge.closeAll();
  await trading.closeAll();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  await poBridge.closeAll();
  await trading.closeAll();
  process.exit(0);
});
