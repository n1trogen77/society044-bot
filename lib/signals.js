/**
 * Signal Engine — monitors currency pairs and fires notifications at 80%+.
 *
 * In production, this consumes real candle data from PO WebSocket.
 * Currently uses simulated EMA/RSI logic with realistic drift.
 *
 * Env vars:
 *   SIGNAL_INTERVAL_MS   — update interval (default 5000)
 *   SIGNAL_NOTIFY_THRESHOLD — min % to trigger notification (default 80)
 *   SIGNAL_COOLDOWN_MS   — min time between notifications per pair (default 300000 = 5 min)
 */
const telegram = require('./telegram');

const INTERVAL = parseInt(process.env.SIGNAL_INTERVAL_MS) || 5000;
const THRESHOLD = parseInt(process.env.SIGNAL_NOTIFY_THRESHOLD) || 80;
const COOLDOWN = parseInt(process.env.SIGNAL_COOLDOWN_MS) || 300000;

// ── Pair definitions ──
const PAIRS = {
  'EUR/USD': { tf: 'M1', ema9: 1.0847, ema21: 1.0832, rsi: 62, adx: 28, dir: 'long', pct: 72, vol: 0.0001 },
  'GBP/JPY': { tf: 'M1', ema9: 193.65, ema21: 193.80, rsi: 78, adx: 18, dir: 'short', pct: 68, vol: 0.03 },
  'BTC/USD': { tf: 'M5', ema9: 103450, ema21: 103200, rsi: 58, adx: 24, dir: 'long', pct: 65, vol: 15 },
  'USD/JPY': { tf: 'M1', ema9: 149.85, ema21: 149.70, rsi: 74, adx: 22, dir: 'short', pct: 70, vol: 0.02 },
  'AUD/USD': { tf: 'M1', ema9: 0.6535, ema21: 0.6520, rsi: 55, adx: 20, dir: 'long', pct: 60, vol: 0.00008 },
};

const state = {};
const lastNotify = {};
let timer = null;
const listeners = new Set(); // WebSocket listeners for real-time feed

function rnd(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

function initState() {
  for (const [pair, cfg] of Object.entries(PAIRS)) {
    state[pair] = { ...cfg, lastUpdate: Date.now() };
  }
}

/**
 * Simulate one tick of market data for a pair.
 * In production, replace with real candle-based EMA/RSI calculation.
 */
function tick(pair) {
  const s = state[pair];
  if (!s) return;

  // Drift EMA values
  const drift = (Math.random() - 0.5) * 2 * s.vol;
  s.ema9 += drift;
  s.ema21 += drift * 0.6;

  // Drift RSI
  s.rsi = Math.max(20, Math.min(85, s.rsi + rnd(-3, 3)));

  // Drift ADX
  s.adx = Math.max(10, Math.min(50, s.adx + rnd(-2, 2)));

  // Direction logic based on indicators
  const emaSpread = s.ema9 - s.ema21;
  const emaBullish = emaSpread > 0;

  if (s.rsi > 75 && s.dir === 'long' && Math.random() > 0.4) s.dir = 'short';
  if (s.rsi < 30 && s.dir === 'short' && Math.random() > 0.4) s.dir = 'long';
  if (s.adx > 25 && emaBullish && s.dir === 'short' && Math.random() > 0.5) s.dir = 'long';
  if (s.adx > 25 && !emaBullish && s.dir === 'long' && Math.random() > 0.5) s.dir = 'short';

  // Confidence / percentage
  let base = 50;
  // EMA alignment adds confidence
  if ((s.dir === 'long' && emaBullish) || (s.dir === 'short' && !emaBullish)) base += 15;
  // RSI confirmation
  if (s.dir === 'long' && s.rsi > 50 && s.rsi < 70) base += 10;
  if (s.dir === 'short' && s.rsi < 50 && s.rsi > 30) base += 10;
  // ADX trend strength
  if (s.adx > 25) base += 8;
  if (s.adx > 35) base += 5;
  // Noise
  base += rnd(-5, 5);

  s.pct = Math.max(50, Math.min(96, base));
  s.lastUpdate = Date.now();
}

/**
 * Format price for display.
 */
function fmtPrice(pair, val) {
  if (pair === 'BTC/USD') return Math.round(val).toLocaleString();
  if (pair === 'GBP/JPY' || pair === 'USD/JPY') return val.toFixed(2);
  return val.toFixed(4);
}

/**
 * Run one cycle: update all pairs, check thresholds, notify.
 */
async function cycle() {
  for (const pair of Object.keys(state)) {
    tick(pair);
    const s = state[pair];

    // Broadcast to WebSocket listeners
    const payload = {
      type: 'signal_update',
      pair,
      direction: s.dir,
      pct: s.pct,
      rsi: s.rsi,
      ema9: fmtPrice(pair, s.ema9),
      ema21: fmtPrice(pair, s.ema21),
      adx: s.adx,
      strategy: s.dir === 'long' ? 'Trend Following · EMA + RSI' : 'Mean Reversion · BB + RSI',
      timeframe: s.tf,
      timestamp: s.lastUpdate,
    };

    for (const ws of listeners) {
      try { ws.send(JSON.stringify(payload)); } catch { listeners.delete(ws); }
    }

    // Check notification threshold
    if (s.pct >= THRESHOLD) {
      const now = Date.now();
      const last = lastNotify[pair] || 0;

      if (now - last >= COOLDOWN) {
        lastNotify[pair] = now;
        console.log(`[Signals] 🔔 ${pair} hit ${s.pct}% ${s.dir.toUpperCase()} — sending Telegram`);

        telegram.sendSignalNotification({
          pair,
          direction: s.dir,
          pct: s.pct,
          rsi: s.rsi,
          ema9: fmtPrice(pair, s.ema9),
          ema21: fmtPrice(pair, s.ema21),
          adx: s.adx,
          strategy: s.dir === 'long' ? 'Trend Following · EMA + RSI' : 'Mean Reversion · BB + RSI',
          timeframe: s.tf,
        }).catch(err => console.error('[Signals] Telegram error:', err.message));
      }
    }
  }
}

/**
 * Start the signal engine.
 */
function start() {
  if (timer) return;
  initState();
  console.log(`[Signals] Engine started — interval ${INTERVAL}ms, threshold ${THRESHOLD}%, cooldown ${COOLDOWN / 1000}s`);
  timer = setInterval(cycle, INTERVAL);
  // Run first cycle immediately
  cycle();
}

/**
 * Stop the signal engine.
 */
function stop() {
  if (timer) { clearInterval(timer); timer = null; }
  console.log('[Signals] Engine stopped');
}

/**
 * Add a WebSocket listener for real-time signal updates.
 */
function addListener(ws) {
  listeners.add(ws);
  ws.on('close', () => listeners.delete(ws));
  // Send current state immediately
  for (const [pair, s] of Object.entries(state)) {
    try {
      ws.send(JSON.stringify({
        type: 'signal_update',
        pair,
        direction: s.dir,
        pct: s.pct,
        rsi: s.rsi,
        ema9: fmtPrice(pair, s.ema9),
        ema21: fmtPrice(pair, s.ema21),
        adx: s.adx,
        strategy: s.dir === 'long' ? 'Trend Following · EMA + RSI' : 'Mean Reversion · BB + RSI',
        timeframe: s.tf,
        timestamp: s.lastUpdate,
      }));
    } catch {}
  }
}

/**
 * Get current state of all pairs.
 */
function getState() {
  const out = {};
  for (const [pair, s] of Object.entries(state)) {
    out[pair] = {
      direction: s.dir,
      pct: s.pct,
      rsi: s.rsi,
      ema9: fmtPrice(pair, s.ema9),
      ema21: fmtPrice(pair, s.ema21),
      adx: s.adx,
      strategy: s.dir === 'long' ? 'Trend Following · EMA + RSI' : 'Mean Reversion · BB + RSI',
      timeframe: s.tf,
      lastUpdate: s.lastUpdate,
    };
  }
  return out;
}

module.exports = { start, stop, addListener, getState };
