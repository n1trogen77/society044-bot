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
const { scoreSeries } = require('./scoring');

const PO_MODE = poFeed.isConfigured();
const FINNHUB_MODE = !PO_MODE && marketData.isConfigured();
const INTERVAL = parseInt(process.env.SIGNAL_INTERVAL_MS) || (FINNHUB_MODE ? 15000 : 5000);
const THRESHOLD = parseInt(process.env.SIGNAL_NOTIFY_THRESHOLD) || 80;
const COOLDOWN = parseInt(process.env.SIGNAL_COOLDOWN_MS) || 300000;

// ── Dynamic pair management ──
// No hardcoded seeds in PO mode: pairs are discovered from the feed.
// In simulated mode, a small set is seeded for demo purposes.
const SIMULATED_PAIRS = {
  'EUR/USD':     { tf: 'M1', ema9: 1.0847, ema21: 1.0832, rsi: 62, adx: 28, dir: 'long', pct: 72, vol: 0.0001 },
  'GBP/JPY':     { tf: 'M1', ema9: 193.65, ema21: 193.80, rsi: 78, adx: 18, dir: 'short', pct: 68, vol: 0.03 },
  'BTC/USD':     { tf: 'M5', ema9: 103450, ema21: 103200, rsi: 58, adx: 24, dir: 'long', pct: 65, vol: 15 },
  'USD/JPY':     { tf: 'M1', ema9: 149.85, ema21: 149.70, rsi: 74, adx: 22, dir: 'short', pct: 70, vol: 0.02 },
  'AUD/USD':     { tf: 'M1', ema9: 0.6535, ema21: 0.6520, rsi: 55, adx: 20, dir: 'long', pct: 60, vol: 0.00008 },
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

/**
 * Initialize or add a pair to the engine.
 * In PO mode pairs are added dynamically as the feed discovers them.
 */
function ensurePair(pair) {
  if (state[pair]) return false; // already exists
  const tf = pair.startsWith('BTC') || pair.startsWith('ETH') ? 'M5' : 'M1';
  state[pair] = { tf, ema9: 0, ema21: 0, rsi: 50, adx: 20, dir: 'long', pct: 50, lastUpdate: Date.now(), live: false };
  priceHistory[pair] = [];
  return true; // new pair added
}

function initState() {
  if (PO_MODE) {
    // PO mode: seed all known pairs from the map, real data overwrites on first tick
    for (const pair of poFeed.getAllPairs()) {
      ensurePair(pair);
    }
    console.log('[Signals] 🟢 PO FEED MODE — real-time prices from Pocket Option');
    console.log(`[Signals] Tracking ${Object.keys(state).length} pairs (dynamic — new pairs auto-detected)`);
    _initPOFeed();
  } else if (FINNHUB_MODE) {
    for (const [pair, cfg] of Object.entries(SIMULATED_PAIRS)) {
      state[pair] = { ...cfg, lastUpdate: Date.now() };
      priceHistory[pair] = [cfg.ema9];
    }
    console.log('[Signals] 🟡 FINNHUB MODE — REST polling');
  } else {
    for (const [pair, cfg] of Object.entries(SIMULATED_PAIRS)) {
      state[pair] = { ...cfg, lastUpdate: Date.now() };
      priceHistory[pair] = [cfg.ema9];
    }
    console.log('[Signals] ⚪ SIMULATED MODE — set PO_FEED_SSID or FINNHUB_API_KEY for real data');
  }
}

// Indicators need EMA21 + RSI14 on candles: don't signal until warmed up
const MIN_CANDLES = parseInt(process.env.SIGNAL_MIN_CANDLES) || 35;
const TF_MS = { M1: 60000, M5: 300000 };

/**
 * Check if a standard (non-OTC) forex pair is inside trading hours.
 * Forex: Sunday 22:00 UTC — Friday 22:00 UTC.
 * Outside that window, PO demo still sends ticks but they're meaningless.
 * OTC pairs trade 24/7, so they always return true.
 */
function isForexOpen(pair) {
  if (PO_MODE && poFeed.getPayout(pair)!=null) return true;
  if (pair.includes('OTC')) return true; // OTC always open
  if (/^(BTC|ETH)/.test(pair)) return true; // crypto 24/7
  const now = new Date();
  const day = now.getUTCDay(); // 0=Sun, 6=Sat
  const hour = now.getUTCHours();
  // Saturday: always closed
  if (day === 6) return false;
  // Sunday: open only after 22:00 UTC
  if (day === 0 && hour < 22) return false;
  // Friday: closed after 22:00 UTC
  if (day === 5 && hour >= 22) return false;
  return true;
}

/**
 * Wire up PO feed events → signal engine.
 * Ticks are aggregated into candles of the pair's timeframe; priceHistory holds
 * closes of finished candles. The live candle's close is kept separately.
 */
function _initPOFeed() {
  poFeed.on('listed',({pair})=>ensurePair(pair));
  poFeed.on('price', (data) => {
    const pair = data.pair;
    if (!Number.isFinite(data.price)) return;
    // Auto-add new pair if discovered from PO stream
    if (ensurePair(pair)) {
      console.log(`[Signals] 🆕 New pair discovered: ${pair}`);
    }
    const s = state[pair];
    if (!s) return;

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
    ensurePair(pair);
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
    for (const [pair,s] of Object.entries(state)) {
      s.live=false;
      s._status='offline';
      s._activeSignal=null;
      delete s._candleBucket;
      delete s._candleClose;
      delete s._candleFull;
      priceHistory[pair]=[];
      for (const ws of listeners) {
        try { ws.send(JSON.stringify({type:'signal_update',pair,live:false,status:'offline',payout:null})); }
        catch {listeners.delete(ws);}
      }
    }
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

  // Confidence — use scoreSeries logic via inline helper
  let base = 50;
  const emaAlign = (s.dir === 'long' && emaBullish) || (s.dir === 'short' && !emaBullish);
  const avgP = (s.ema9 + s.ema21) / 2 || 1;
  const emaStr = Math.abs(emaSpread) / avgP;
  if (emaAlign) base += 8 + Math.min(8, Math.round(emaStr * 5000));
  else base -= 2 + Math.min(5, Math.round(emaStr * 3000));
  if (s.dir === 'long') {
    if (s.rsi > 50 && s.rsi <= 70) base += Math.round((s.rsi - 50) * 0.5);
    else if (s.rsi > 70) base += Math.max(0, 10 - Math.round((s.rsi - 70) * 0.5));
    else if (s.rsi < 50) base -= Math.round((50 - s.rsi) * 0.2);
  } else {
    if (s.rsi < 50 && s.rsi >= 30) base += Math.round((50 - s.rsi) * 0.5);
    else if (s.rsi < 30) base += Math.max(0, 10 - Math.round((30 - s.rsi) * 0.5));
    else if (s.rsi > 50) base -= Math.round((s.rsi - 50) * 0.2);
  }
  if (s.adx > 15) base += Math.min(10, Math.round((s.adx - 15) / 3));
  base += rnd(-3, 3);

  s.pct = Math.max(50, Math.min(96, base));
  s.lastUpdate = Date.now();
}

/**
 * Update a pair's state from a real market quote (Finnhub mode).
 */
function tickReal(pair, quote) {
  const s = state[pair];
  if (!s || !quote) return;

  const history = priceHistory[pair];
  history.push(quote.current);
  if (history.length > 100) history.shift();

  // Use scoreSeries for all calculations
  if (history.length >= 10) {
    const r = scoreSeries(history, s.dir);
    s.ema9 = r.ema9; s.ema21 = r.ema21; s.rsi = r.rsi; s.adx = r.adx;
    s.dir = r.dir; s.pct = r.pct;
  }

  s.pct = Math.max(50, Math.min(96, s.pct));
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
  const r = scoreSeries(closed.concat([s._candleClose]), s.dir);
  s.ema9 = r.ema9; s.ema21 = r.ema21; s.rsi = r.rsi; s.adx = r.adx; s.dir = r.dir; s.pct = r.pct;
  s.lastUpdate = Date.now();
}

/**
 * Format price for display.
 */
function fmtPrice(pair, val) {
  if (!Number.isFinite(val)) return '—';
  // Crypto: no decimals
  if (pair.startsWith('BTC') || pair.startsWith('ETH')) return Math.round(val).toLocaleString();
  // JPY pairs: 2 decimals
  if (pair.includes('JPY')) return val.toFixed(2);
  // Exotic pairs with large values (ARS, COP, RUB, etc.): 2 decimals
  if (val > 10) return val.toFixed(2);
  // Standard forex: 4-5 decimals
  return val.toFixed(val < 1 ? 5 : 4);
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
  const GONE_MS = 600000; // 10 min no ticks → remove from active display

  for (const pair of Object.keys(state)) {
    const s = state[pair];

    // PO mode: signals only from a live PO feed. No live data → no signals, no broadcast.
    if (PO_MODE) {
      const hist = priceHistory[pair];
      const warm = hist.length >= MIN_CANDLES;
      // Closed markets can keep sending a frozen/near-frozen quote from PO demo.
      // Check if price spread over last 10 candles is below 0.001% of avg → effectively frozen.
      const last10 = hist.slice(-10).concat(Number.isFinite(s._candleClose) ? [s._candleClose] : []).filter(Number.isFinite);
      const l10max = last10.length ? Math.max(...last10) : 0;
      const l10min = last10.length ? Math.min(...last10) : 0;
      const l10avg = (l10max + l10min) / 2 || 1;
      const flat = warm && last10.length >= 5 && (l10max - l10min) / l10avg < 0.00001;
      // Market hours check: non-OTC forex pairs are closed on weekends
      const marketClosed = !isForexOpen(pair);
      let status = 'live';
      const feedStatus=poFeed.status(pair);
      if (feedStatus!=='live') status=feedStatus;
      else if (marketClosed) status = 'closed (market hours)';
      else if (!warm) status = `warming up (${hist.length}/${MIN_CANDLES} candles)`;
      else if (flat) status = 'closed (price frozen)';

      const key = status.startsWith('warming') ? 'warming up' : status;
      if ((s._statusKey || '') !== key) {
        s._statusKey = key;
        (statusChanges[status] = statusChanges[status] || []).push(pair);
      }
      s._status = status;
      if (status !== 'live') {
        if (s.live) for (const ws of listeners) {
          try {ws.send(JSON.stringify({type:'signal_update',pair,live:false,status,payout:null}));}
          catch {listeners.delete(ws);}
        }
        s.live=false;
        s._activeSignal=null;
        continue;
      }
      tickFromHistory(pair);
      s.live = true;
    } else if (realQuotes && realQuotes.get(pair)) {
      tickReal(pair, realQuotes.get(pair));
      s.live = true;
    } else {
      // Simulated mode: skip non-OTC pairs during closed market hours
      if (!isForexOpen(pair)) {
        s._status = 'closed (market hours)';
        s.live = false;
        continue; // don't broadcast closed pairs
      }
      tick(pair); // simulated: never notifies (see threshold check below)
      s.live = false;
    }

    // Broadcast to WebSocket listeners
    const payload = {
      type: 'signal_update',
      payout: PO_MODE && s.live ? poFeed.getPayout(pair) : null,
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
      live: !!s.live,
      status: s._status || (s.live ? 'live' : 'offline'),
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
  if (PO_MODE) {
    setTimeout(() => {
      if (!timer) return;
      const live=Object.values(getState()).filter(s=>s.live);
      console.log('[Signals] Feed check',JSON.stringify({...poFeed.diagnostics(),
        live:live.length,withPayout:live.filter(s=>s.payout!=null).length}));
    },60000).unref();
  }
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
  // Send current state immediately (only active pairs)
  const st = getState();
  for (const [pair, data] of Object.entries(st)) {
    try {
      ws.send(JSON.stringify({
        type: 'signal_update',
        pair,
        direction: data.direction,
        pct: data.confidence,
        payout: data.payout,
        rsi: data.rsi,
        ema9: data.ema9,
        ema21: data.ema21,
        adx: data.adx,
        strategy: data.strategy,
        timeframe: data.timeframe,
        timestamp: data.lastUpdate,
        live: data.live,
        status: data.status,
      }));
    } catch {}
  }
}

/**
 * Get current state of all pairs.
 */
function getState() {
  const out = {};
  const now = Date.now();
  for (const [pair, s] of Object.entries(state)) {
    // Skip pairs that never received any data (subscribed but PO didn't respond)
    if (PO_MODE && poFeed.payoutAge(pair,now)==null && !s._lastPoTime && priceHistory[pair].length === 0) continue;
    // Skip pairs gone for > 10 min (no longer available on PO)
    if (PO_MODE && poFeed.payoutAge(pair,now)==null && s._lastPoTime && now - s._lastPoTime > 600000 && !s.live) continue;
    const current=PO_MODE ? poFeed.status(pair,now) : null;
    const live=!!s.live && (!PO_MODE || (current==='live' && isForexOpen(pair)));
    const payout = PO_MODE && live ? poFeed.getPayout(pair) : null;
    out[pair] = {
      direction: s.dir,
      confidence: s.pct,
      payoutAgeSec: payout==null ? null : poFeed.payoutAge(pair,now),
      payout: payout,                       // PO payout % (e.g. 92), null if unknown
      rsi: s.rsi,
      ema9: fmtPrice(pair, s.ema9),
      ema21: fmtPrice(pair, s.ema21),
      adx: s.adx,
      strategy: s.dir === 'long' ? 'Trend Following · EMA + RSI' : 'Mean Reversion · BB + RSI',
      timeframe: s.tf,
      lastUpdate: s.lastUpdate,
      live,
      status: live ? 'live' : PO_MODE && current!=='live' ? current :
        PO_MODE && !isForexOpen(pair) ? 'closed (market hours)' : PO_MODE && !s._lastPoTime ? 'warming up' : s._status || 'offline',
    };
  }
  return out;
}

module.exports = { start, stop, addListener, getState };
