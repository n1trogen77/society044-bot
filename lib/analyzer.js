/**
 * On-demand signal analysis for a chosen pair and trade duration.
 *
 * Keeps raw price points [PO ms, price, candleMs|0] per pair from history and the live
 * stream, builds candles sized for the requested expiry and scores them with
 * the same rules as the background engine.
 */
const poFeed = require('./po-feed');
const { scoreSeries } = require('./scoring');

const MIN_CANDLES = 35;
const KEEP_MS = 4 * 60 * 60 * 1000; // 4h of points per pair

// Trade duration (s) → candle size (s) used for the analysis
const EXPIRY_CANDLE = { 15: 5, 30: 10, 60: 15, 120: 30, 300: 60 };
const EXPIRIES = Object.keys(EXPIRY_CANDLE).map(Number);

const points = {}; // pair → [[ms, price], ...] sorted by time

function _trim(arr) {
  const cutoff = (arr.length ? arr[arr.length - 1][0] : 0) - KEEP_MS;
  let i = 0;
  while (i < arr.length && arr[i][0] < cutoff) i++;
  if (i) arr.splice(0, i);
}

function _addLive({ pair, price, time }) {
  if (!Number.isFinite(price) || !Number.isFinite(time)) return;
  const arr = points[pair] || (points[pair] = []);
  if (arr.length && time < arr[arr.length - 1][0]) return; // out of order
  arr.push([time, price, 0]);
  if (arr.length % 500 === 0) _trim(arr);
}

function _addHistory({ pair, points: pts }) {
  const arr = (points[pair] || []).concat(pts.filter(p => Number.isFinite(p[0]) && Number.isFinite(p[1])));
  arr.sort((a, b) => a[0] - b[0]);
  // de-duplicate identical timestamps (keep the last)
  const out = [];
  for (const p of arr) {
    if (out.length && out[out.length - 1][0] === p[0]) out[out.length - 1] = p;
    else out.push(p);
  }
  _trim(out);
  points[pair] = out;
}

let _wired = false;
function init() {
  if (_wired) return;
  _wired = true;
  poFeed.on('disconnected',()=>{ for(const name of Object.keys(points)) delete points[name]; });
  poFeed.on('price', _addLive);
  poFeed.on('historyPoints', _addHistory);
}

/** Candle closes of `periodMs`, contiguous run ending at the current (open) candle. */
function _closes(pair, periodMs, limit) {
  const arr = points[pair] || [];
  const closes = [];
  let newer;
  for (let i = arr.length - 1; i >= 0 && closes.length < limit;) {
    const [ms, price, src] = arr[i];
    // Candle-derived history can be too coarse for this expiry.
    if (src && src > periodMs) { i--; continue; }
    const bucket = Math.floor(ms / periodMs);
    if (newer != null && newer - bucket > 3) break;
    // Walking backwards, the previous close also fills up to two empty buckets.
    const count = newer == null ? 1 : newer - bucket;
    for (let n = 0; n < count && closes.length < limit; n++) closes.push(price);
    newer = bucket;

    // Jump to the previous candle instead of walking up to 120 ticks per minute.
    const start = bucket * periodMs;
    let low = 0, high = i;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (arr[mid][0] < start) low = mid + 1;
      else high = mid;
    }
    i = low - 1;
  }
  return closes.reverse();
}

/**
 * @param {string} pair     e.g. 'EUR/USD OTC'
 * @param {number} expiry   trade duration in seconds (15, 30, 60, 120, 300)
 * @param {object} status   { live, status } from the signal engine
 */
function analyze(pair, expiry, status, limit = Infinity) {
  if (!EXPIRY_CANDLE[expiry]) return { available: false, reason: 'bad_expiry' };
  if (!status) return { available: false, reason: 'unknown_pair' };
  if (!poFeed.connected) return { available: false, reason: 'offline' };
  if (!status.live) {
    const reason = String(status.status || '').startsWith('closed') ? 'market_closed' : 'warming_up';
    return { available: false, reason };
  }

  const candleSec = EXPIRY_CANDLE[expiry];
  const closes = _closes(pair, candleSec * 1000, limit);
  if (closes.length < MIN_CANDLES) return { available: false, reason: 'warming_up', candles: closes.length };

  const r = scoreSeries(closes.slice(-200));
  const recent = closes.slice(-30);
  return {
    available: true,
    pair,
    expiry,
    candleSec,
    direction: r.dir,
    pct: r.pct,
    rsi: r.rsi,
    ema9: r.ema9,
    ema21: r.ema21,
    adx: r.adx,
    price: r.price,
    support: Math.min(...recent),
    resistance: Math.max(...recent),
    candles: closes.length,
    generatedAt: Date.now(),
  };
}

module.exports = { init, analyze, EXPIRIES };
