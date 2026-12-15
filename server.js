require('dotenv').config();
const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const WsClient = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');
const cookieParser = require('cookie-parser');
const path = require('path');

const { initDb, query, getOne, getAll } = require('./lib/db');
const auth = require('./lib/auth');
const codes = require('./lib/codes');
const poBridge = require('./lib/po-bridge');
const trading = require('./lib/trading');
const signals = require('./lib/signals');
const analyzer = require('./lib/analyzer');
const telegram = require('./lib/telegram');
const tgBot = require('./lib/tg-bot');
const aiAnalysis = require('./lib/ai-analysis');

const app = express();

// ── WebSocket servers (declared early for use in custom request handler) ──
const poProxy = new WebSocketServer({ noServer: true });
const testWss = new WebSocketServer({ noServer: true });

// Custom HTTP server: intercept WebSocket upgrades BEFORE Express touches the socket.
// Railway's proxy makes the socket read-only by the time 'upgrade' event fires,
// so we must do handleUpgrade synchronously inside the 'request' event callback,
// before the response object drains the socket.
const server = http.createServer((req, res) => {
  if (req.headers.upgrade && req.headers.upgrade.toLowerCase() === 'websocket') {
    const { pathname } = new URL(req.url, `http://${req.headers.host}`);
    console.log('[WS Intercept] path:', pathname, 'writable:', req.socket.writable,
      'destroyed:', req.socket.destroyed);

    const wss = pathname === '/po-proxy' ? poProxy : (pathname === '/ws-test' ? testWss : null);
    if (wss && req.socket.writable) {
      wss.handleUpgrade(req, req.socket, Buffer.alloc(0), (ws) => {
        console.log('[WS Intercept] Upgraded', pathname, 'OK');
        if (pathname === '/ws-test') {
          ws.send('hello from server');
          ws.on('message', (d) => { ws.send('echo: ' + d.toString()); });
        } else {
          wss.emit('connection', ws, req);
        }
      });
    } else {
      console.error('[WS Intercept] Socket not writable or unknown path, destroying');
      req.socket.destroy();
    }
    return; // Do NOT pass to Express
  }
  // Non-WebSocket requests go to Express as normal
  app(req, res);
});

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
const SESSION_COOKIE = 's044_token';

// ── Middleware ────────────────────────────────────────────
// Handle WebSocket upgrade INSIDE Express middleware (before socket becomes non-writable)
// Railway's proxy fires both 'request' and 'upgrade' events; by the time 'upgrade' fires
// the socket is already read-only. Doing handleUpgrade here, in the 'request' event context,
// catches the socket while it's still writable.
app.use((req, res, next) => {
  if (req.headers.upgrade && req.headers.upgrade.toLowerCase() === 'websocket') {
    const { pathname } = new URL(req.url, `http://${req.headers.host}`);
    console.log('[WS via Express] path:', pathname, 'writable:', req.socket.writable);

    if (pathname === '/po-proxy') {
      poProxy.handleUpgrade(req, req.socket, Buffer.alloc(0), (ws) => {
        console.log('[WS via Express] Upgraded /po-proxy OK');
        poProxy.emit('connection', ws, req);
      });
    } else if (pathname === '/ws-test') {
      testWss.handleUpgrade(req, req.socket, Buffer.alloc(0), (ws) => {
        console.log('[WS via Express] Upgraded /ws-test OK');
        ws.send('hello from server');
        ws.on('message', (d) => { ws.send('echo: ' + d.toString()); });
      });
    } else {
      req.socket.destroy();
    }
    return; // Don't call next() — we handled it
  }
  next();
});
app.use(express.json({ limit: '12mb' }));
app.use(cookieParser());

// CORS — allow artifact on claude.ai + any custom domain
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// Auth middleware — attaches req.user if valid session
async function withAuth(req, res, next) {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || req.cookies[SESSION_COOKIE] || req.headers['x-token'];
  req.user = await auth.validateSession(token);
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

app.post('/api/register', async (req, res) => {
  const { email, password, inviteCode } = req.body;

  if (!email || !password || !inviteCode) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  if (password.length < 6) {
    return res.status(400).json({ error: 'password_too_short' });
  }

  try {
    const result = await auth.register(email, password, inviteCode);

    if (!result.ok) {
      const statusMap = { invalid_code: 400, email_taken: 409 };
      return res.status(statusMap[result.error] || 400).json({ error: result.error });
    }

    res.json({ ok: true, userId: result.userId, token: result.token });
  } catch (err) {
    console.error('Register error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  try {
    const result = await auth.login(email, password);

    if (!result.ok) {
      return res.status(401).json({ error: result.error });
    }

    res.json({ ok: true, userId: result.userId, token: result.token });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/logout', requireAuth, async (req, res) => {
  const authHeader = req.headers['authorization'];
  const bearerToken = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const token = bearerToken || req.cookies[SESSION_COOKIE] || req.headers['x-token'];
  await auth.logout(token);
  res.clearCookie(SESSION_COOKIE);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, async (req, res) => {
  try {
    const poSession = await poBridge.getStoredSession(req.user.user_id);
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

app.post('/api/codes/generate', requireAdmin, async (req, res) => {
  try {
    const count = Math.min(req.body.count || 1, 50);
    const newCodes = await codes.generateCodes(count);
    res.json({ ok: true, codes: newCodes });
  } catch (err) {
    console.error('Code generation error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/codes', requireAdmin, async (req, res) => {
  try {
    const allCodes = await codes.listCodes();
    res.json({ codes: allCodes });
  } catch (err) {
    console.error('List codes error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/codes/validate/:code', async (req, res) => {
  try {
    const valid = await codes.validateCode(req.params.code);
    res.json({ valid });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

// ── Partner Requests (admin) ─────────────────────────────

app.get('/api/partners/pending', requireAdmin, async (req, res) => {
  try {
    const rows = await getAll(
      `SELECT * FROM partner_requests WHERE status = 'pending' ORDER BY created_at ASC`
    );
    res.json({ requests: rows });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/partners', requireAdmin, async (req, res) => {
  try {
    const status = req.query.status || 'all';
    const where = status === 'all' ? '' : `WHERE status = $1`;
    const params = status === 'all' ? [] : [status];
    const rows = await getAll(
      `SELECT * FROM partner_requests ${where} ORDER BY created_at DESC LIMIT 100`,
      params
    );
    res.json({ requests: rows });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

// ── PO Manual SSID ───────────────────────────────────────

app.post('/api/po/manual-ssid', requireAuth, async (req, res) => {
  const { ssid, isDemo } = req.body;
  if (!ssid || ssid.length < 10) {
    return res.status(400).json({ error: 'invalid_ssid', message: 'SSID is required (min 10 chars)' });
  }

  try {
    await query(`
      INSERT INTO po_sessions (user_id, ssid, is_demo, connected_at, last_active, status)
      VALUES ($1, $2, $3, NOW(), NOW(), 'active')
      ON CONFLICT(user_id) DO UPDATE SET
        ssid = EXCLUDED.ssid,
        is_demo = EXCLUDED.is_demo,
        connected_at = NOW(),
        last_active = NOW(),
        status = 'active'
    `, [req.user.user_id, ssid, isDemo !== false]);

    res.json({ ok: true, message: 'SSID saved' });
  } catch (err) {
    console.error('Manual SSID error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── PO Bridge Routes ─────────────────────────────────────

// Diagnostic: direct HTTP login (bypasses Puppeteer)
app.post('/api/po/direct-login', (req, res, next) => {
  // Allow admin key OR normal auth
  if (req.headers['x-admin-key'] === process.env.ADMIN_KEY) return next();
  requireAuth(req, res, next);
}, async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) {
    return res.status(400).json({ error: 'missing_fields' });
  }
  try {
    const result = await poBridge.directHttpLogin(email, password);
    res.json(result);
  } catch (err) {
    console.error('[DirectHTTP] Error:', err);
    res.status(500).json({ error: 'direct_login_error', message: err.message, stack: err.stack?.substring(0, 500) });
  }
});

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

app.get('/api/po/status', requireAuth, async (req, res) => {
  try {
    const session = await poBridge.getStoredSession(req.user.user_id);
    if (!session) {
      return res.json({ connected: false });
    }
    res.json({
      connected: true,
      isDemo: !!session.is_demo,
      lastActive: session.last_active,
      status: session.status,
    });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/po/disconnect', requireAuth, async (req, res) => {
  await poBridge.closeBridge(req.user.user_id);
  await query(
    "UPDATE po_sessions SET status = 'disconnected' WHERE user_id = $1",
    [req.user.user_id]
  );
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

app.get('/api/trade/history', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const trades = await getAll(
      'SELECT * FROM trades WHERE user_id = $1 ORDER BY opened_at DESC LIMIT $2',
      [req.user.user_id, limit]
    );
    res.json({ trades });
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/trade/stats', requireAuth, async (req, res) => {
  try {
    const stats = await getOne(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN result = 'win' THEN 1 ELSE 0 END) as wins,
        SUM(CASE WHEN result = 'loss' THEN 1 ELSE 0 END) as losses,
        SUM(CASE WHEN result = 'tie' THEN 1 ELSE 0 END) as ties,
        COALESCE(SUM(pnl), 0) as "totalPnl"
      FROM trades
      WHERE user_id = $1
    `, [req.user.user_id]);
    res.json(stats);
  } catch (err) {
    res.status(500).json({ error: 'server_error' });
  }
});

// ── WebSocket (live trading feed) ────────────────────────

const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', async (ws, req) => {
  // Extract token from query string
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');
  const user = await auth.validateSession(token);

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

// ── Signal Engine Routes ────────────────────────────────

// Get current signal state for all pairs
app.get('/api/signals', async (req, res) => {
  res.json({ signals: signals.getState() });
});

// On-demand signal for a pair and trade duration: /api/signal?pair=EUR/USD%20OTC&expiry=60
app.get('/api/signal', requireAuth, async (req, res) => {
  const pair = String(req.query.pair || '');
  const expiry = parseInt(req.query.expiry);
  const status = signals.getState()[pair];
  res.json(analyzer.analyze(pair, expiry, status));
});

// Admin: test Telegram notification
app.post('/api/signals/test-notify', requireAdmin, async (req, res) => {
  try {
    const me = await telegram.getMe();
    if (!me.ok) {
      return res.status(400).json({ error: 'bot_invalid', message: 'Bot token invalid or not set', details: me });
    }

    const result = await telegram.sendMessage(
      '✅ *Society 044 — Test*\n\nУведомления работают.\nEngine v5.1 · Signal threshold: ' +
      (process.env.SIGNAL_NOTIFY_THRESHOLD || 80) + '%'
    );

    res.json({ ok: result?.ok || false, bot: me.result?.username, result });
  } catch (err) {
    res.status(500).json({ error: 'telegram_error', message: err.message });
  }
});

// Admin: get signal engine status
app.get('/api/signals/status', requireAdmin, async (req, res) => {
  const state = signals.getState();
  const pairs = Object.entries(state).map(([pair, s]) => ({
    pair,
    direction: s.direction,
    pct: s.pct,
    rsi: s.rsi,
    adx: s.adx,
    lastUpdate: s.lastUpdate,
  }));
  res.json({
    running: true,
    threshold: parseInt(process.env.SIGNAL_NOTIFY_THRESHOLD) || 80,
    cooldownSec: (parseInt(process.env.SIGNAL_COOLDOWN_MS) || 300000) / 1000,
    telegramConfigured: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    pairs,
  });
});

// ── AI Chart Analysis ───────────────────────────────────

// Analyze chart image — requires auth
// Body: { image: "base64...", mediaType?: "image/png", prompt?: "дополнительный контекст" }
app.post('/api/analysis', requireAuth, async (req, res) => {
  const { image, mediaType, prompt } = req.body;

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'ai_not_configured', message: 'ANTHROPIC_API_KEY not set' });
  }

  // Text-only trading question (no image)
  if (!image && prompt) {
    try {
      const result = await aiAnalysis.answerTradingQuestion(prompt);
      if (!result.ok) {
        return res.status(400).json({ error: 'query_failed', message: result.error });
      }
      if (result.text) {
        return res.json({ ok: true, text: result.text });
      }
      return res.json({ ok: true, analysis: result.analysis });
    } catch (err) {
      console.error('[TextQuery] Error:', err.message);
      return res.status(500).json({ error: 'server_error', message: err.message });
    }
  }

  if (!image) {
    return res.status(400).json({ error: 'missing_image', message: 'Send base64-encoded chart image in "image" field' });
  }

  // Strip data URI prefix if present
  let base64 = image;
  let detectedType = mediaType || 'image/png';
  const dataUriMatch = image.match(/^data:(image\/\w+);base64,(.+)$/);
  if (dataUriMatch) {
    detectedType = dataUriMatch[1];
    base64 = dataUriMatch[2];
  }

  try {
    const result = await aiAnalysis.analyzeAndSave(
      req.user.user_id,
      base64,
      detectedType,
      prompt
    );

    if (!result.ok) {
      console.error('[Analysis] Failed:', result.error, result.raw ? result.raw.substring(0, 200) : '');
      return res.status(400).json({ error: 'analysis_failed', message: result.error });
    }

    res.json({
      ok: true,
      id: result.id,
      analysis: result.analysis,
      created_at: result.created_at,
    });
  } catch (err) {
    console.error('[Analysis] Error:', err.message);
    res.status(500).json({ error: 'server_error', message: err.message });
  }
});

// Get analysis history — requires auth
app.get('/api/analysis/history', requireAuth, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const history = await aiAnalysis.getHistory(req.user.user_id, limit);
    res.json({ ok: true, analyses: history });
  } catch (err) {
    console.error('[Analysis] History error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── SPA fallback ─────────────────────────────────────────
// Debug endpoint to check PO session state
app.get('/api/po/debug', requireAuth, async (req, res) => {
  try {
    const session = await poBridge.getStoredSession(req.user.user_id);
    res.json({
      hasSession: !!session,
      ssid: session?.ssid ? session.ssid.substring(0, 8) + '...' : null,
      uid: session?.po_uid || null,
      isDemo: session?.is_demo,
      bridgeStatus: poBridge.getStatus?.() || 'unknown',
    });
  } catch (e) {
    res.json({ error: e.message });
  }
});

// WS test page — open /ws-test-page to verify WebSocket works on Railway
app.get('/ws-test-page', (req, res) => {
  res.send(`<!DOCTYPE html><html><body><h2>WS Test</h2><pre id="log"></pre><script>
const l=document.getElementById('log');function log(m){l.textContent+=m+'\\n';}
const proto=location.protocol==='https:'?'wss:':'ws:';
const ws=new WebSocket(proto+'//'+location.host+'/ws-test');
ws.onopen=()=>{log('OPEN');ws.send('ping');};
ws.onmessage=e=>log('MSG: '+e.data);
ws.onerror=()=>log('ERROR');
ws.onclose=e=>log('CLOSE code:'+e.code+' clean:'+e.wasClean);
</script></body></html>`);
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Fallback upgrade handler — only fires if Express middleware didn't catch it
server.on('upgrade', (request, socket, head) => {
  const { pathname } = new URL(request.url, `http://${request.headers.host}`);
  console.log('[WS Upgrade Fallback] path:', pathname,
    'writable:', socket.writable, 'destroyed:', socket.destroyed);
  // If we get here, middleware already handled it or socket is dead
  if (!socket.destroyed && socket.writable) {
    console.log('[WS Upgrade Fallback] Socket still writable — handling here');
    const wss = pathname === '/po-proxy' ? poProxy : (pathname === '/ws-test' ? testWss : null);
    if (wss) {
      wss.handleUpgrade(request, socket, head, (ws) => {
        console.log('[WS Upgrade Fallback] Upgraded OK for', pathname);
        wss.emit('connection', ws, request);
      });
    } else {
      socket.destroy();
    }
  }
});

poProxy.on('error', (err) => {
  console.error('[PO WS Proxy] Server error:', err.message);
});

poProxy.on('connection', async (ws, req) => {
  console.log('[PO WS Proxy] Client connected');
  try {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const token = url.searchParams.get('token');
  const user = await auth.validateSession(token);

  if (!user) {
    console.log('[PO WS Proxy] Unauthorized — invalid token');
    ws.send(JSON.stringify({ type: 'error', error: 'unauthorized' }));
    ws.close();
    return;
  }
  console.log('[PO WS Proxy] Authenticated user:', user.user_id);

  let poWs = null;
  let storedSSID = null;
  let storedUid = null;

  try {
    const session = await poBridge.getStoredSession(user.user_id);
    if (session && session.ssid) {
      storedSSID = session.ssid;
      storedUid = session.po_uid || null;
      console.log('[PO WS Proxy] Stored SSID found:', storedSSID.substring(0, 8) + '...', 'uid:', storedUid || '(none)');
    } else {
      console.log('[PO WS Proxy] No stored SSID found');
    }
  } catch (e) {
    console.error('[PO WS Proxy] Failed to get stored session:', e.message);
  }

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      console.log('[PO WS Proxy] Client msg:', msg.cmd);
      switch (msg.cmd) {
        case 'connect': {
          const ssid = storedSSID || msg.ssid;
          if (!ssid) {
            console.log('[PO WS Proxy] No SSID available');
            ws.send(JSON.stringify({ type: 'status', state: 'error', error: 'No SSID. Connect PO account first.' }));
            return;
          }
          console.log('[PO WS Proxy] Connecting to PO with SSID:', ssid.substring(0, 8) + '...');
          const demo = msg.demo !== undefined ? msg.demo : true;
          // Use correct endpoint: demo-api-eu for demo, api-eu for live
          const poHost = demo ? 'demo-api-eu.po.market' : 'api-eu.po.market';
          const poUrl = `wss://${poHost}/socket.io/?EIO=4&transport=websocket`;
          console.log('[PO WS Proxy] Target:', poUrl, 'demo:', demo);
          try {
            const wsOpts = {
              headers: { 'Origin': 'https://pocketoption.com', 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
            };
            // Route through residential proxy to avoid datacenter IP blocks
            if (process.env.PROXY_URL && process.env.PROXY_USER && process.env.PROXY_PASS) {
              let proxyUser = process.env.PROXY_COUNTRY
                ? `${process.env.PROXY_USER}__cr.${process.env.PROXY_COUNTRY}`
                : process.env.PROXY_USER;
              // Sticky session for consistent IP during WS connection
              proxyUser += `__s.ws${Date.now()}`;
              let pUrl = process.env.PROXY_URL;
              // Ensure proxy URL has protocol prefix
              if (!pUrl.startsWith('http://') && !pUrl.startsWith('https://')) {
                pUrl = 'http://' + pUrl;
              }
              const proxyUrl = pUrl.replace('://', `://${proxyUser}:${process.env.PROXY_PASS}@`);
              wsOpts.agent = new HttpsProxyAgent(proxyUrl);
              console.log('[PO WS Proxy] Using residential proxy, country:', process.env.PROXY_COUNTRY || 'any');
            } else {
              console.log('[PO WS Proxy] WARNING: No proxy configured — PROXY_URL:', !!process.env.PROXY_URL, 'PROXY_USER:', !!process.env.PROXY_USER, 'PROXY_PASS:', !!process.env.PROXY_PASS);
            }
            console.log('[PO WS Proxy] Creating WS to:', poUrl);
            poWs = new WsClient(poUrl, wsOpts);
          } catch (e) {
            console.error('[PO WS Proxy] WS create error:', e.message, e.stack);
            ws.send(JSON.stringify({ type: 'status', state: 'error', error: e.message }));
            return;
          }
          poWs.on('open', () => {
            console.log('[PO WS Proxy] PO WS opened to', poUrl);
            ws.send(JSON.stringify({ type: 'status', state: 'ws_open' }));
          });
          poWs.on('message', (data, isBinary) => {
            // Binary frames from PO (price updates, balance, trade results)
            if (isBinary) {
              try {
                const b64 = Buffer.from(data).toString('base64');
                ws.send(JSON.stringify({ type: 'bin', data: b64 }));
              } catch (e) {}
              return;
            }
            const frame = data.toString();
            if (frame.startsWith('0{')) { poWs.send('40'); return; }
            if (frame.startsWith('40')) {
              ws.send(JSON.stringify({ type: 'status', state: 'auth_ready' }));
              // Match exact auth format from PO page (from extractSSID logs)
              const uidNum = storedUid ? parseInt(storedUid, 10) || 0 : 0;
              const authPayload = {
                session: ssid,
                isDemo: demo ? 1 : 0,
                uid: uidNum,
                platform: 2,
                isFastHistory: true,
                isOptimized: true
              };
              poWs.send('42["auth",' + JSON.stringify(authPayload) + ']');
              console.log('[PO WS Proxy] Auth sent — uid:', uidNum, 'demo:', demo, 'ssid:', ssid.substring(0, 8) + '...');
              return;
            }
            try { ws.send(JSON.stringify({ type: 'msg', data: frame })); } catch (e) {}
          });
          poWs.on('close', (code, reason) => {
            console.log('[PO WS Proxy] PO WS closed, code:', code, 'reason:', reason?.toString());
            try { ws.send(JSON.stringify({ type: 'status', state: 'disconnected' })); } catch (e) {}
            poWs = null;
          });
          poWs.on('error', (err) => {
            console.error('[PO WS Proxy] PO WS error:', err.message, err.code || '', err.stack?.split('\n')[1] || '');
            try { ws.send(JSON.stringify({ type: 'status', state: 'error', error: err.message })); } catch (e) {}
          });
          break;
        }
        case 'send':
          if (poWs && poWs.readyState === WsClient.OPEN) poWs.send(msg.data);
          break;
        case 'disconnect':
          if (poWs) { try { poWs.close(); } catch (e) {} poWs = null; }
          break;
      }
    } catch (e) { console.error('PO proxy message error:', e.message); }
  });

  ws.on('close', () => {
    console.log('[PO WS Proxy] Client disconnected');
    if (poWs) { try { poWs.close(); } catch (e) {} poWs = null; }
  });

  ws.on('error', (err) => {
    console.error('[PO WS Proxy] Client WS error:', err.message);
  });

  } catch (err) {
    console.error('[PO WS Proxy] Connection handler error:', err.message, err.stack);
    try { ws.send(JSON.stringify({ type: 'error', error: 'server_error' })); ws.close(); } catch (e) {}
  }
});

// ── Startup ──────────────────────────────────────────────
(async () => {
  await initDb();

  // Cleanup expired sessions every hour
  setInterval(() => auth.cleanupExpiredSessions(), 3600 * 1000);

  // Start signal engine (analyzer listens to the same PO feed)
  analyzer.init();
  signals.start();
  if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
    console.log('[Startup] Telegram notifications enabled');
  } else {
    console.log('[Startup] Telegram not configured — set TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID');
  }

  // Start Telegram partner verification bot
  tgBot.start();

  server.listen(PORT, () => {
    console.log(`Society 044 Bot running on http://localhost:${PORT}`);
  });
})();

// Graceful shutdown
process.on('SIGINT', async () => {
  console.log('Shutting down...');
  tgBot.stop();
  signals.stop();
  require('./lib/po-feed').stop();
  await poBridge.closeAll();
  await trading.closeAll();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  tgBot.stop();
  signals.stop();
  require('./lib/po-feed').stop();
  await poBridge.closeAll();
  await trading.closeAll();
  process.exit(0);
});
