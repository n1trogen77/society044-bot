require('dotenv').config();
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');

const { initDb } = require('./lib/db');
const auth = require('./lib/auth');
const codes = require('./lib/codes');
const signals = require('./lib/signals');
const analyzer = require('./lib/analyzer');
const scanner = require('./lib/scanner');
const demo24 = require('./lib/po-demo-bot');
const otc = require('./lib/otc-archive');
const telegram = require('./lib/telegram');
const tgBot = require('./lib/tg-bot');
const aiAnalysis = require('./lib/ai-analysis');
const rl = require('./lib/rate-limit');
const mailer = require('./lib/mailer');
const emailCodes = require('./lib/email-codes');

const app = express();
const server = http.createServer(app);

const PORT = process.env.PORT || 3000;
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const AI_DAILY_PER_USER = parseInt(process.env.AI_DAILY_LIMIT, 10) || 30;
const AI_DAILY_GLOBAL = parseInt(process.env.AI_GLOBAL_DAILY_LIMIT, 10) || 500;
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const PROMPT_MAX = 1000;

// ── Platform ─────────────────────────────────────────────
app.disable('x-powered-by');
// Railway terminates TLS in front of us; trust exactly one proxy hop so req.ip is the real client IP
app.set('trust proxy', parseInt(process.env.TRUST_PROXY_HOPS, 10) || 1);

// ── Security headers ─────────────────────────────────────
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (req.path.startsWith('/api/')) {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' });
  }
  next();
});

// ── CORS: same-origin only, unless an origin is explicitly allow-listed ──
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.set({
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Vary': 'Origin',
    });
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Body parsing: big limit only where chart images are uploaded ──
app.use('/api/analysis', express.json({ limit: '12mb' }));
app.use(express.json({ limit: '100kb' }));

// ── Global API throttle per IP ───────────────────────────
app.use('/api/', rl.limiter({ name: 'api', limit: 300, windowMs: MIN, keyFn: req => req.ip }));

app.get('/api/partner/credit', tgBot.partnerPostback);

app.get('/index.html', (req, res) => {
  const query = req.originalUrl.slice(req.path.length);
  res.redirect(301, '/' + query);
});
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

// ── Auth helpers ─────────────────────────────────────────
function bearer(req) {
  const h = req.headers['authorization'];
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : null;
}

async function withAuth(req, res, next) {
  try {
    req.user = await auth.validateSession(bearer(req));
    next();
  } catch {
    res.status(503).json({ error: 'session_unavailable' });
  }
}

function requireAuth(req, res, next) {
  withAuth(req, res, () => {
    if (!req.user) return res.status(401).json({ error: 'unauthorized' });
    next();
  });
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Admin key: header only (never in URLs/logs), constant-time compare, brute-force throttled
const adminThrottle = rl.limiter({ name: 'admin', limit: 20, windowMs: 15 * MIN, keyFn: req => req.ip });
function requireAdmin(req, res, next) {
  adminThrottle(req, res, () => {
    const key = req.headers['x-admin-key'];
    if (ADMIN_KEY.length < 16 || typeof key !== 'string' || !safeEqual(key, ADMIN_KEY)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    next();
  });
}

const byUser = (name, limit, windowMs, error) =>
  rl.limiter({ name, limit, windowMs, error, keyFn: req => req.user && req.user.user_id });

// ── Auth Routes ──────────────────────────────────────────

const codeErrorStatus = { code_cooldown: 429, rate_limited: 429, mail_unavailable: 503 };
function sendCodeError(res, r) {
  if (r.retryAfter) res.set('Retry-After', String(r.retryAfter));
  return res.status(codeErrorStatus[r.error] || 400).json({ error: r.error, retryAfter: r.retryAfter });
}

// Step 1. Validates everything; if email is configured, sends a code instead of creating the account.
app.post('/api/register',
  rl.limiter({ name: 'register', limit: 10, windowMs: HOUR, keyFn: req => req.ip }),
  async (req, res) => {
    const { email, password, inviteCode } = req.body || {};
    if (![email, password, inviteCode].every(v => typeof v === 'string' && v.trim())) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    if (inviteCode.length > 32) return res.status(400).json({ error: 'invalid_code' });

    try {
      if (!mailer.enabled()) {
        const result = await auth.register(email, password, inviteCode);
        if (!result.ok) {
          const statusMap = { invalid_code: 400, email_taken: 409 };
          return res.status(statusMap[result.error] || 400).json({ error: result.error });
        }
        return res.json({ ok: true, userId: result.userId, token: result.token });
      }

      const normEmail = auth.normalizeEmail(email);
      const invalid = auth.validateCredentials(normEmail, password);
      if (invalid) return res.status(400).json({ error: invalid });
      if (!(await auth.inviteAvailable(inviteCode))) return res.status(400).json({ error: 'invalid_code' });
      if (await auth.emailTaken(normEmail)) return res.status(409).json({ error: 'email_taken' });

      const payload = { passwordHash: await auth.hashPassword(password), inviteCode: inviteCode.trim().toUpperCase() };
      const sent = await emailCodes.issue('register', normEmail, payload);
      if (!sent.ok) return sendCodeError(res, sent);
      res.json({ ok: true, verify: true, email: normEmail, ttlMin: sent.ttlMin });
    } catch (err) {
      console.error('Register error:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

// Step 2. Code from the email → account is created (email marked verified).
app.post('/api/register/confirm',
  rl.limiter({ name: 'register-confirm', limit: 20, windowMs: 15 * MIN, keyFn: req => req.ip }),
  async (req, res) => {
    const { email, code } = req.body || {};
    if (typeof email !== 'string' || typeof code !== 'string') return res.status(400).json({ error: 'missing_fields' });
    try {
      const normEmail = auth.normalizeEmail(email);
      const check = await emailCodes.verify('register', normEmail, code);
      if (!check.ok) return res.status(400).json({ error: check.error, attemptsLeft: check.attemptsLeft });
      const { passwordHash, inviteCode } = check.payload || {};
      if (!passwordHash || !inviteCode) return res.status(400).json({ error: 'code_expired' });
      const result = await auth.createAccount(normEmail, passwordHash, inviteCode, true);
      if (!result.ok) {
        const statusMap = { invalid_code: 400, email_taken: 409 };
        return res.status(statusMap[result.error] || 400).json({ error: result.error });
      }
      res.json({ ok: true, userId: result.userId, token: result.token });
    } catch (err) {
      console.error('Register confirm error:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

// Password reset step 1. Same answer whether or not the account exists (no email enumeration).
app.post('/api/password/forgot',
  rl.limiter({ name: 'forgot', limit: 10, windowMs: HOUR, keyFn: req => req.ip }),
  async (req, res) => {
    const { email } = req.body || {};
    if (typeof email !== 'string' || !email.trim()) return res.status(400).json({ error: 'missing_fields' });
    if (!mailer.enabled()) return res.status(503).json({ error: 'mail_disabled' });
    try {
      const normEmail = auth.normalizeEmail(email);
      if (await auth.emailTaken(normEmail)) {
        const sent = await emailCodes.issue('reset', normEmail);
        if (!sent.ok && sent.error === 'mail_unavailable') return res.status(503).json({ error: 'mail_unavailable' });
      }
      res.json({ ok: true, ttlMin: emailCodes.TTL_MIN });
    } catch (err) {
      console.error('Forgot password error:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

// Password reset step 2. Code + new password → password changed, all old sessions revoked.
app.post('/api/password/reset',
  rl.limiter({ name: 'reset', limit: 20, windowMs: 15 * MIN, keyFn: req => req.ip }),
  async (req, res) => {
    const { email, code, password } = req.body || {};
    if (![email, code, password].every(v => typeof v === 'string' && v)) return res.status(400).json({ error: 'missing_fields' });
    const normEmail = auth.normalizeEmail(email);
    if (password.length < auth.PASSWORD_MIN) return res.status(400).json({ error: 'password_too_short' });
    if (password.length > auth.PASSWORD_MAX) return res.status(400).json({ error: 'password_too_long' });
    try {
      const check = await emailCodes.verify('reset', normEmail, code);
      if (!check.ok) return res.status(400).json({ error: check.error, attemptsLeft: check.attemptsLeft });
      const result = await auth.resetPassword(normEmail, password);
      if (!result.ok) return res.status(400).json({ error: result.error });
      rl.clear('login-acct:' + normEmail);
      res.json({ ok: true, userId: result.userId, token: result.token });
    } catch (err) {
      console.error('Password reset error:', err.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

// Public flags the UI needs before login
app.get('/api/auth/config', (req, res) => {
  res.json({ emailVerification: mailer.enabled(), passwordReset: mailer.enabled() });
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body || {};
  if (![email, password].every(v => typeof v === 'string' && v.trim())) {
    return res.status(400).json({ error: 'missing_fields' });
  }

  // Failure budget: per IP and per account. Successful login gives the attempt back.
  const ipKey = 'login-ip:' + req.ip;
  const acctKey = 'login-acct:' + auth.normalizeEmail(email).slice(0, 254);
  const a = rl.hit(ipKey, 20, 15 * MIN);
  const b = rl.hit(acctKey, 8, 15 * MIN);
  if (!a.ok || !b.ok) {
    const retry = Math.max(a.ok ? 0 : a.retryAfterSec, b.ok ? 0 : b.retryAfterSec);
    res.set('Retry-After', String(retry));
    return res.status(429).json({ error: 'rate_limited', retryAfter: retry });
  }

  try {
    const result = await auth.login(email, password);
    if (!result.ok) return res.status(401).json({ error: result.error });
    rl.forgive(ipKey); rl.forgive(acctKey);
    res.json({ ok: true, userId: result.userId, token: result.token });
  } catch (err) {
    console.error('Login error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.post('/api/logout', requireAuth, async (req, res) => {
  try { await auth.logout(bearer(req)); }
  catch { return res.status(503).json({ error: 'session_unavailable' }); }
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({
    userId: req.user.user_id,
    email: req.user.email,
    isAdmin: !!req.user.is_admin,
  });
});

// ── Invite Codes (admin) ─────────────────────────────────

app.post('/api/codes/generate', requireAdmin, async (req, res) => {
  try {
    const count = Math.max(1, Math.min(parseInt(req.body && req.body.count, 10) || 1, 50));
    const newCodes = await codes.generateCodes(count);
    res.json({ ok: true, codes: newCodes });
  } catch (err) {
    console.error('Code generation error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/codes', requireAdmin, async (req, res) => {
  try {
    res.json({ codes: await codes.listCodes() });
  } catch (err) {
    console.error('List codes error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── Signal Engine Routes (verified members only) ─────────

app.get('/api/signals', requireAuth, byUser('signals', 120, MIN), (req, res) => {
  res.set('Cache-Control','no-store');
  res.json({ signals: signals.getState() });
});

demo24.mount(app,requireAuth,byUser('demo24',60,MIN));

app.get('/api/scanner', requireAuth, byUser('scanner', 60, MIN), (req, res) => {
  const result = scanner.scan(req.query);
  res.status(result.error ? 400 : 200).json(result);
});

// On-demand signal for a pair and trade duration: /api/signal?pair=EUR/USD%20OTC&expiry=60
app.get('/api/signal', requireAuth, byUser('signal', 60, MIN), (req, res) => {
  const pair = String(req.query.pair || '').slice(0, 40);
  const expiry = Number(req.query.expiry);
  const state = signals.getState();
  const status = Object.hasOwn(state, pair) ? state[pair] : undefined;
  res.json(analyzer.analyze(pair, expiry, status));
});

// Admin: test Telegram notification
app.post('/api/signals/test-notify', requireAdmin, async (req, res) => {
  try {
    const me = await telegram.getMe();
    if (!me.ok) return res.status(400).json({ error: 'bot_invalid' });
    const result = await telegram.sendMessage(
      '✅ *Society 044 — Test*\n\nУведомления работают.\nSignal threshold: ' +
      (process.env.SIGNAL_NOTIFY_THRESHOLD || 80) + '%'
    );
    res.json({ ok: !!(result && result.ok), bot: me.result && me.result.username });
  } catch (err) {
    console.error('[TestNotify] Error:', err.message);
    res.status(500).json({ error: 'telegram_error' });
  }
});

// Admin: signal engine status
app.get('/api/signals/status', requireAdmin, (req, res) => {
  const state = signals.getState();
  const pairs = Object.entries(state).map(([pair, s]) => ({
    pair, direction: s.direction, pct: s.confidence, rsi: s.rsi, adx: s.adx, lastUpdate: s.lastUpdate,
    payout:s.payout, payoutAgeSec:s.payoutAgeSec, live:s.live, status:s.status,
  }));
  res.json({
    running: true,
    feed: require('./lib/po-feed').diagnostics(),
    otcArchive: otc.status(),
    threshold: parseInt(process.env.SIGNAL_NOTIFY_THRESHOLD, 10) || 80,
    cooldownSec: (parseInt(process.env.SIGNAL_COOLDOWN_MS, 10) || 300000) / 1000,
    telegramConfigured: !!(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    pairs,
  });
});

// ── AI Chart Analysis (costs money per call → per-user + global daily caps) ──

app.post('/api/analysis', requireAuth, byUser('ai-min', 4, MIN), async (req, res) => {
  const { image, mediaType, prompt } = req.body || {};

  if (!process.env.ANTHROPIC_API_KEY) {
    return res.status(503).json({ error: 'ai_not_configured' });
  }
  if (prompt != null && (typeof prompt !== 'string' || prompt.length > PROMPT_MAX)) {
    return res.status(400).json({ error: 'prompt_too_long' });
  }
  const hasImage = typeof image === 'string' && image.length > 0;
  if (!hasImage && !(prompt && prompt.trim())) {
    return res.status(400).json({ error: 'missing_image' });
  }

  let base64 = null;
  let detectedType = 'image/png';
  if (hasImage) {
    base64 = image;
    if (typeof mediaType === 'string') detectedType = mediaType;
    const m = image.match(/^data:(image\/[a-z+]+);base64,(.+)$/s);
    if (m) { detectedType = m[1]; base64 = m[2]; }
    if (!IMAGE_TYPES.has(detectedType)) return res.status(400).json({ error: 'unsupported_image' });
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(base64.slice(0, 2000))) return res.status(400).json({ error: 'invalid_image' });
  }

  // Quotas are counted only for requests that will actually hit the paid API
  const userDay = rl.hit('ai-day:' + req.user.user_id, AI_DAILY_PER_USER, DAY);
  if (!userDay.ok) {
    res.set('Retry-After', String(userDay.retryAfterSec));
    return res.status(429).json({ error: 'quota_exceeded', retryAfter: userDay.retryAfterSec });
  }
  const globalDay = rl.hit('ai-day:global', AI_DAILY_GLOBAL, DAY);
  if (!globalDay.ok) {
    rl.forgive('ai-day:' + req.user.user_id);
    console.error('[Analysis] Global daily AI limit reached:', AI_DAILY_GLOBAL);
    return res.status(503).json({ error: 'ai_busy' });
  }

  try {
    if (!hasImage) {
      const result = await aiAnalysis.answerTradingQuestion(prompt.trim());
      if (!result.ok) return res.status(400).json({ error: 'query_failed' });
      return result.text ? res.json({ ok: true, text: result.text }) : res.json({ ok: true, analysis: result.analysis });
    }

    const result = await aiAnalysis.analyzeAndSave(req.user.user_id, base64, detectedType, prompt);
    if (!result.ok) {
      console.error('[Analysis] Failed:', result.error, result.raw ? String(result.raw).substring(0, 200) : '');
      return res.status(400).json({ error: 'analysis_failed' });
    }
    res.json({ ok: true, id: result.id, analysis: result.analysis, created_at: result.created_at });
  } catch (err) {
    console.error('[Analysis] Error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

app.get('/api/analysis/history', requireAuth, async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(parseInt(req.query.limit, 10) || 20, 100));
    res.json({ ok: true, analyses: await aiAnalysis.getHistory(req.user.user_id, limit) });
  } catch (err) {
    console.error('[Analysis] History error:', err.message);
    res.status(500).json({ error: 'server_error' });
  }
});

// ── Unknown API routes: JSON 404 (never the SPA shell) ───
app.use('/api/', (req, res) => res.status(404).json({ error: 'not_found' }));

// All SPA routes are fragments on /. Unknown paths must not duplicate the homepage.
app.get('*', (req, res) => {
  res.status(404).set('X-Robots-Tag', 'noindex').send(
    '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<title>Страница не найдена — SOCIETY 044</title><link rel="stylesheet" href="/terminal.css">' +
    '<main class="not-found"><p>SOCIETY 044</p><h1>404 — Страница не найдена</h1>' +
    '<a class="button primary" href="/">На главную</a></main></html>'
  );
});

// ── Error handler: no stack traces or internals to clients ──
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'payload_too_large' });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid_json' });
  console.error('[Server] Unhandled error:', err.message);
  res.status(500).json({ error: 'server_error' });
});

// ── Startup ──────────────────────────────────────────────
module.exports = { app, server };
if (require.main === module && process.env.RAILWAY_SERVICE_NAME === 'society044-testflow') {
  // One-shot staging job. Never start the public API, live feed or Telegram polling.
  const result = require('node:child_process').spawnSync(process.execPath,
    ['test/staging-check.cjs'],
    {stdio:'inherit', env:{PATH:process.env.PATH}, timeout:120000});
  process.exitCode = result.status ?? 1;
} else if (require.main === module) {
  (async () => {
    await initDb();

    if (ADMIN_KEY && ADMIN_KEY.length < 16) {
      console.warn('[Security] ADMIN_KEY is shorter than 16 chars — admin API is disabled until it is replaced');
    }

    // Cleanup expired sessions every hour
    setInterval(() => {
      auth.cleanupExpiredSessions().catch(e => console.error('[Sessions] cleanup:', e.message));
      emailCodes.cleanup().catch(e => console.error('[EmailCodes] cleanup:', e.message));
    }, HOUR);
    console.log('[Startup] Email:', mailer.enabled() ? 'enabled via ' + mailer.provider() : 'disabled (set RESEND_API_KEY or BREVO_API_KEY + MAIL_FROM)');

    // Start signal engine (analyzer listens to the same PO feed)
    demo24.start(require('./lib/po-feed'));
    analyzer.init();
    otc.start(require('./lib/po-feed'));
    signals.start();
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
      console.log('[Startup] Telegram notifications enabled');
    } else {
      console.log('[Startup] Telegram not configured — set TELEGRAM_BOT_TOKEN & TELEGRAM_CHAT_ID');
    }

    // Partner verification Telegram bot
    if (process.env.TELEGRAM_POLLING !== 'false') tgBot.start();

    server.listen(PORT, () => {
      console.log(`Society 044 running on http://localhost:${PORT}`);
    });
  })();

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    setTimeout(() => process.exit(0), 8000).unref();
    console.log('Shutting down...');
    tgBot.stop();
    signals.stop();
    require('./lib/po-feed').stop();
    await otc.stop();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
