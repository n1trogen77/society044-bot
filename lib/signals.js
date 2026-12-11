/**
 * Signal Engine — monitors currency pairs and fires notifications at 80%+.
 *
 * Data source priority:
 *   1. PO Feed (PO_FEED_SSID) — real-time prices from Pocket Option WebSocket
 *   2. Finnhub (FINNHUB_API_KEY) — REST polling every 15s
 *   3. Simulated drift — random walk (fallback)
 *
 * Env vars:
 *   PO_FEED_SSID            — PO demo session for 24/7 price feed (highest priority)
 *   FINNHUB_API_KEY         — free key from finnhub.io (fallback)
 *   SIGNAL_INTERVAL_MS      — recalc interval (default 5000)
 *   SIGNAL_NOTIFY_THRESHOLD — min % to trigger notification (default 80)
 *   SIGNAL_COOLDOWN_MS      — min time between notifications per pair (default 300000 = 5 min)
 */
const telegram = require('./telegram');
const marketData = require('./market-data');
const poFeed = require('./po-feed');

const PO_MODE = poFeed.isConfigured();
const FINNHUB_MODE = !PO_MODE && marketData.isConfigured();
const INTERVAL = parseInt(process.env.SIGNAL_INTERVAL_MS) || (FINNHUB_MODE ? 15000 : 5000);
const THRESHOLD = parseInt(process.env.SIGNAL_NOTIFY_THRESHOLD) || 80;
const COOLDOWN = parseInt(process.env.SIGNAL_COOLDOWN_MS) || 300000;

// ── Pair definitions (seeds — overwritten by real data when available) ──
const PAIRS = {
  'EUR/USD':     { tf: 'M1', ema9: 1.0847, ema21: 1.0832, rsi: 62, adx: 28, dir: 'long', pct: 72, vol: 0.0001 },
  'GBP/JPY':     { tf: 'M1', ema9: 193.65, ema21: 193.80, rsi: 78, adx: 18, dir: 'short', pct: 68, vol: 0.03 },
  'BTC/USD':     { tf: 'M5', ema9: 103450, ema21: 103200, rsi: 58, adx: 24, dir: 'long', pct: 65, vol: 15 },
  'USD/JPY':     { tf: 'M1', ema9: 149.85, ema21: 149.70, rsi: 74, adx: 22, dir: 'short', pct: 70, vol: 0.02 },
  'AUD/USD':     { tf: 'M1', ema9: 0.6535, ema21: 0.6520, rsi: 55, adx: 20, dir: 'long', pct: 60, vol: 0.00008 },
  // OTC pairs
  'EUR/USD OTC': { tf: 'M1', ema9: 1.0852, ema21: 1.0838, rsi: 64, adx: 26, dir: 'long', pct: 70, vol: 0.0001 },
  'EUR/GBP OTC': { tf: 'M1', ema9: 0.8345, ema21: 0.8358, rsi: 72, adx: 19, dir: 'short', pct: 65, vol: 0.00008 },
  'USD/CHF OTC': { tf: 'M1', ema9: 0.8912, ema21: 0.8898, rsi: 57, adx: 21, dir: 'long', pct: 68, vol: 0.00009 },
  'GBP/USD OTC': { tf: 'M1', ema9: 1.2648, ema21: 1.2665, rsi: 76, adx: 25, dir: 'short', pct: 72, vol: 0.0001 },
  'AUD/CAD OTC': { tf: 'M1', ema9: 0.9145, ema21: 0.9130, rsi: 52, adx: 18, dir: 'long', pct: 63, vol: 0.00008 },
};

const state = {};
const lastNotify = {};
const priceHistory = {}; // pair -> array of recent prices (up to 100)
let timer = null;
const listeners = new Set(); // WebSocket listeners for real-time feed

function rnd(min, max) { return Math.floor(Math.random() * (max - min + 1)) + min; }

function initState() {
  for (const [pair, cfg] of Object.entries(PAIRS)) {
    state[pair] = { ...cfg, lastUpdate: Date.now() };
    // PO mode: history = closed candle closes only, no fake seed price
    priceHistory[pair] = PO_MODE ? [] : [cfg.ema9];
  }

  if (PO_MODE) {
    console.log('[Signals] 🟢 PO FEED MODE — real-time prices from Pocket Option');
    _initPOFeed();
  } else if (FINNHUB_MODE) {
    console.log('[Signals] 🟡 FINNHUB MODE — REST polling');
  } else {
    console.log('[Signals] ⚪ SIMULATED MODE — set PO_FEED_SSID or FINNHUB_API_KEY for real data');
  }
}

// Indicators need EMA21 + RSI14 on candles: don't signal until warmed up
const MIN_CANDLES = parseInt(process.env.SIGNAL_MIN_CANDLES) || 35;
const STALE_MS = 120000; // no ticks for 2 min → market closed / feed stalled
const TF_MS = { M1: 60000, M5: 300000 };

/**
 * Wire up PO feed events → signal engine.
 * Ticks are aggregated into candles of the pair's timeframe; priceHistory holds
 * closes of finished candles. The live candle's close is kept separately.
 */
function _initPOFeed() {
  poFeed.on('price', (data) => {
    const pair = data.pair;
    const s = state[pair];
    if (!s || !Number.isFinite(data.price)) return;

    const now = typeof data.time === 'number' ? data.time : Date.now();
    const bucket = Math.floor(now / (TF_MS[s.tf] || 60000));

    if (s._candleBucket !== undefined && bucket !== s._candleBucket) {
      // Previous candle closed. A first partial candle (from before we connected) is dropped.
      if (s._candleFull) {
        priceHistory[pair].push(s._candleClose);
        if (priceHistory[pair].length > 200) priceHistory[pair].shift();
      }
      s._candleFull = true;
    }
    s._candleBucket = bucket;
    s._candleClose = data.price;

    s._lastPoPrice = data.price;
    s._lastPoTime = Date.now();
  });

  // Prefill closed candles from PO history so warm-up takes minutes, not 35+
  poFeed.on('history', ({ pair, closes, lastBucket, source }) => {
    const s = state[pair];
    if (!s || !closes.length) return;
    const have = priceHistory[pair];
    if (closes.length <= have.length) return; // already have more real candles
    priceHistory[pair] = closes.slice(-200);
    // Make the live tick aggregator continue right after the history
    if (s._candleBucket === undefined || s._candleBucket <= lastBucket) {
      s._candleBucket = lastBucket + 1;
      s._candleFull = true;
      s._candleClose = closes[closes.length - 1];
    }
    console.log(`[Signals] ${pair}: loaded ${closes.length} candles from PO history (${source})`);
  });

  poFeed.on('connected', () => {
    console.log('[Signals] PO feed connected — prices flowing');
  });

  poFeed.on('disconnected', () => {
    console.log('[Signals] PO feed disconnected — signals paused until reconnect');
  });

  poFeed.start();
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
 * Update a pair's state from a real market quote.
 */
function tickReal(pair, quote) {
  const s = state[pair];
  if (!s || !quote) return;

  // Add price to history (keep last 100)
  const history = priceHistory[pair];
  history.push(quote.current);
  if (history.length > 100) history.shift();

  // Calculate real indicators
  s.ema9 = marketData.calcEMA(history, 9);
  s.ema21 = marketData.calcEMA(history, 21);
  s.rsi = Math.round(marketData.calcRSI(history, 14));

  // ADX approximation from price volatility
  if (history.length >= 14) {
    const recent = history.slice(-14);
    const moves = [];
    for (let i = 1; i < recent.length; i++) {
      moves.push(Math.abs(recent[i] - recent[i - 1]));
    }
    const avgMove = moves.reduce((a, b) => a + b, 0) / moves.length;
    const avgPrice = recent.reduce((a, b) => a + b, 0) / recent.length;
    s.adx = Math.min(50, Math.max(10, Math.round((avgMove / avgPrice) * 10000)));
  }

  // Direction logic
  const emaSpread = s.ema9 - s.ema21;
  const emaBullish = emaSpread > 0;
  const priceAboveEma = quote.current > s.ema21;

  if (emaBullish && priceAboveEma && s.rsi > 40 && s.rsi < 75) {
    s.dir = 'long';
  } else if (!emaBullish && !priceAboveEma && s.rsi > 25 && s.rsi < 60) {
    s.dir = 'short';
  }
  // Overbought/oversold reversal
  if (s.rsi > 75) s.dir = 'short';
  if (s.rsi < 25) s.dir = 'long';

  // Confidence calculation
  let base = 50;
  if ((s.dir === 'long' && emaBullish) || (s.dir === 'short' && !emaBullish)) base += 15;
  if (s.dir === 'long' && s.rsi > 50 && s.rsi < 70) base += 10;
  if (s.dir === 'short' && s.rsi < 50 && s.rsi > 30) base += 10;
  if (s.adx > 25) base += 8;
  if (s.adx > 35) base += 5;
  // Real data bonus — higher confidence when indicators align
  const momentum = (quote.current - quote.open) / quote.open;
  if ((s.dir === 'long' && momentum > 0) || (s.dir === 'short' && momentum < 0)) base += 5;

  s.pct = Math.max(50, Math.min(96, base));
  s.lastUpdate = Date.now();
}

/**
 * Update a pair's state from accumulated PO price history.
 * Unlike tickReal (single quote), this uses the full price array
 * built from streaming PO WebSocket ticks.
 */
function tickFromHistory(pair) {
  const s = state[pair];
  const closed = priceHistory[pair];
  if (!s || !closed || closed.length < MIN_CANDLES) return;
  // Closed candles + the live candle's current price
  const history = closed.concat([s._candleClose]);

  // Calculate real indicators from price history
  s.ema9 = marketData.calcEMA(history, 9);
  s.ema21 = marketData.calcEMA(history, 21);
  s.rsi = Math.round(marketData.calcRSI(history, 14));

  // ADX approximation from price volatility
  if (history.length >= 14) {
    const recent = history.slice(-14);
    const moves = [];
    for (let i = 1; i < recent.length; i++) {
      moves.push(Math.abs(recent[i] - recent[i - 1]));
    }
    const avgMove = moves.reduce((a, b) => a + b, 0) / moves.length;
    const avgPrice = recent.reduce((a, b) => a + b, 0) / recent.length;
    s.adx = Math.min(50, Math.max(10, Math.round((avgMove / avgPrice) * 10000)));
  }

  // Direction logic
  const emaSpread = s.ema9 - s.ema21;
  const emaBullish = emaSpread > 0;
  const currentPrice = history[history.length - 1];
  const priceAboveEma = currentPrice > s.ema21;

  if (emaBullish && priceAboveEma && s.rsi > 40 && s.rsi < 75) {
    s.dir = 'long';
  } else if (!emaBullish && !priceAboveEma && s.rsi > 25 && s.rsi < 60) {
    s.dir = 'short';
  }
  if (s.rsi > 75) s.dir = 'short';
  if (s.rsi < 25) s.dir = 'long';

  // Confidence
  let base = 50;
  if ((s.dir === 'long' && emaBullish) || (s.dir === 'short' && !emaBullish)) base += 15;
  if (s.dir === 'long' && s.rsi > 50 && s.rsi < 70) base += 10;
  if (s.dir === 'short' && s.rsi < 50 && s.rsi > 30) base += 10;
  if (s.adx > 25) base += 8;
  if (s.adx > 35) base += 5;

  // Momentum from recent price movement
  if (history.length >= 10) {
    const prev = history[history.length - 10];
    const momentum = (currentPrice - prev) / prev;
    if ((s.dir === 'long' && momentum > 0) || (s.dir === 'short' && momentum < 0)) base += 5;
  }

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
  // Fetch Finnhub data if configured (and PO feed is not active)
  let realQuotes = null;
  if (FINNHUB_MODE) {
    try {
      realQuotes = await marketData.fetchAll();
    } catch (err) {
      console.error('[Signals] Market data fetch failed:', err.message);
    }
  }

  const statusChanges = {}; // status → [pairs], logged as one line per cycle

  for (const pair of Object.keys(state)) {
    const s = state[pair];

    // PO mode: signals only from a live PO feed. No live data → no signals, no broadcast.
    if (PO_MODE) {
      const hist = priceHistory[pair];
      const stale = !s._lastPoTime || Date.now() - s._lastPoTime > STALE_MS;
      const warm = hist.length >= MIN_CANDLES;
      // Closed markets can keep sending a frozen quote: no movement over last 10 candles → closed
      const last10 = hist.slice(-10).concat([s._candleClose]);
      const flat = warm && Math.max(...last10) === Math.min(...last10);
      let status = 'live';
      if (!poFeed.connected) status = 'offline';
      else if (stale) status = 'closed (no ticks)';
      else if (!warm) status = `warming up (${hist.length}/${MIN_CANDLES} candles)`;
      else if (flat) status = 'closed (price frozen)';

      const key = status.startsWith('warming') ? 'warming up' : status;
      if ((s._statusKey || '') !== key) {
        s._statusKey = key;
        (statusChanges[status] = statusChanges[status] || []).push(pair);
      }
      s._status = status;
      if (status !== 'live') { s.live = false; continue; }
      tickFromHistory(pair);
      s.live = true;
    } else if (realQuotes && realQuotes.get(pair)) {
      tickReal(pair, realQuotes.get(pair));
      s.live = true;
    } else {
      tick(pair); // simulated: never notifies (see threshold check below)
      s.live = false;
    }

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

    // Check notification threshold — only on live market data, never on simulation
    // A signal is an event, not a state: notify once when a pair enters the zone
    // (or flips direction inside it), not every cooldown while it stays there.
    // Hysteresis: the signal resets only after confidence drops 5 points below threshold.
    if (!s.live || s.pct < THRESHOLD - 5) s._activeSignal = null;

    if (s.live && s.pct >= THRESHOLD && s._activeSignal !== s.dir) {
      const now = Date.now();
      const last = lastNotify[pair] || 0;

      if (now - last >= COOLDOWN) {
        lastNotify[pair] = now;
        s._activeSignal = s.dir;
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

  for (const [status, pairs] of Object.entries(statusChanges)) {
    console.log(`[Signals] ${status}: ${pairs.length === Object.keys(state).length ? 'all pairs' : pairs.join(', ')}`);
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
      live: !!s.live,                       // false → values are placeholders, don't show as a signal
      status: s._status || (s.live ? 'live' : 'offline'),
    };
  }
  return out;
}

module.exports = { start, stop, addListener, getState };
