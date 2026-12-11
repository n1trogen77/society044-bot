/**
 * Signal scoring shared by the background signal engine and on-demand analysis.
 * Input: array of candle closes (oldest → newest, last = current price).
 */
const marketData = require('./market-data');

function scoreSeries(history, prevDir) {
  const ema9 = marketData.calcEMA(history, 9);
  const ema21 = marketData.calcEMA(history, 21);
  const rsi = Math.round(marketData.calcRSI(history, 14));

  // ADX approximation from price volatility
  let adx = 20;
  if (history.length >= 14) {
    const recent = history.slice(-14);
    let sum = 0;
    for (let i = 1; i < recent.length; i++) sum += Math.abs(recent[i] - recent[i - 1]);
    const avgMove = sum / (recent.length - 1);
    const avgPrice = recent.reduce((a, b) => a + b, 0) / recent.length;
    adx = Math.min(50, Math.max(10, Math.round((avgMove / avgPrice) * 10000)));
  }

  const emaBullish = ema9 - ema21 > 0;
  const price = history[history.length - 1];
  const priceAboveEma = price > ema21;

  let dir = prevDir || (emaBullish ? 'long' : 'short');
  if (emaBullish && priceAboveEma && rsi > 40 && rsi < 75) dir = 'long';
  else if (!emaBullish && !priceAboveEma && rsi > 25 && rsi < 60) dir = 'short';
  if (rsi > 75) dir = 'short';
  if (rsi < 25) dir = 'long';

  let base = 50;
  if ((dir === 'long' && emaBullish) || (dir === 'short' && !emaBullish)) base += 15;
  if (dir === 'long' && rsi > 50 && rsi < 70) base += 10;
  if (dir === 'short' && rsi < 50 && rsi > 30) base += 10;
  if (adx > 25) base += 8;
  if (adx > 35) base += 5;
  if (history.length >= 10) {
    const prev = history[history.length - 10];
    const momentum = (price - prev) / prev;
    if ((dir === 'long' && momentum > 0) || (dir === 'short' && momentum < 0)) base += 5;
  }

  return { ema9, ema21, rsi, adx, dir, pct: Math.max(50, Math.min(96, base)), price };
}

module.exports = { scoreSeries };
