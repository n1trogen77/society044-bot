/**
 * Market Data Provider — fetches real forex/crypto quotes.
 *
 * Uses Finnhub.io REST API (free tier: 60 req/min).
 * Fallback: runs without key — signals engine uses simulated drift.
 *
 * Env vars:
 *   FINNHUB_API_KEY  — free key from finnhub.io/register
 */
const https = require('https');

const API_KEY = process.env.FINNHUB_API_KEY || '';

// Finnhub symbol mapping
const SYMBOL_MAP = {
  'EUR/USD': 'OANDA:EUR_USD',
  'GBP/JPY': 'OANDA:GBP_JPY',
  'USD/JPY': 'OANDA:USD_JPY',
  'AUD/USD': 'OANDA:AUD_USD',
  'BTC/USD': 'BINANCE:BTCUSDT',
};

/**
 * Fetch a single quote from Finnhub.
 * Returns { c: current, h: high, l: low, o: open, pc: prev_close, t: timestamp }
 */
function fetchQuote(pair) {
  return new Promise((resolve, reject) => {
    const symbol = SYMBOL_MAP[pair];
    if (!symbol) return reject(new Error(`Unknown pair: ${pair}`));
    if (!API_KEY) return reject(new Error('No FINNHUB_API_KEY'));

    const url = `https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${API_KEY}`;

    const req = https.get(url, { timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (json.error) return reject(new Error(json.error));
          if (!json.c && json.c !== 0) return reject(new Error('Empty quote'));
          resolve({
            pair,
            current: json.c,
            high: json.h,
            low: json.l,
            open: json.o,
            prevClose: json.pc,
            timestamp: json.t ? json.t * 1000 : Date.now(),
          });
        } catch (e) {
          reject(new Error(`Parse error: ${e.message}`));
        }
      });
    });

    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

/**
 * Fetch quotes for all pairs. Returns Map<pair, quote>.
 * Pairs that fail silently return null.
 */
async function fetchAll() {
  const results = new Map();
  const pairs = Object.keys(SYMBOL_MAP);

  // Sequential to respect rate limits (60/min)
  for (const pair of pairs) {
    try {
      const q = await fetchQuote(pair);
      results.set(pair, q);
    } catch (err) {
      results.set(pair, null);
    }
    // Small delay between requests to be polite
    await new Promise(r => setTimeout(r, 200));
  }

  return results;
}

/**
 * Calculate simple EMA from price history.
 */
function calcEMA(prices, period) {
  if (prices.length < period) return prices[prices.length - 1] || 0;
  const k = 2 / (period + 1);
  let ema = prices.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < prices.length; i++) {
    ema = prices[i] * k + ema * (1 - k);
  }
  return ema;
}

/**
 * Calculate RSI from price history.
 */
function calcRSI(prices, period = 14) {
  if (prices.length < period + 1) return 50;
  let gains = 0, losses = 0;
  for (let i = prices.length - period; i < prices.length; i++) {
    const diff = prices[i] - prices[i - 1];
    if (diff > 0) gains += diff;
    else losses += Math.abs(diff);
  }
  const avgGain = gains / period;
  const avgLoss = losses / period;
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return 100 - (100 / (1 + rs));
}

/**
 * Check if API key is configured.
 */
function isConfigured() {
  return !!API_KEY;
}

module.exports = { fetchQuote, fetchAll, calcEMA, calcRSI, isConfigured, SYMBOL_MAP };
