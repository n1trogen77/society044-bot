/**
 * Signal scoring shared by the background signal engine and on-demand analysis.
 * Input: array of candle closes (oldest → newest, last = current price).
 *
 * Confidence is CONTINUOUS so values spread across 50–96 instead of clustering.
 * Hybrid: base bonuses for alignment + scaled bonuses for strength.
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

  const price = history[history.length - 1];
  const emaSpread = ema9 - ema21;
  const emaBullish = emaSpread > 0;
  const priceAboveEma = price > ema21;

  // ── Direction ──
  let dir = prevDir || (emaBullish ? 'long' : 'short');
  if (emaBullish && priceAboveEma && rsi > 40 && rsi < 75) dir = 'long';
  else if (!emaBullish && !priceAboveEma && rsi > 25 && rsi < 60) dir = 'short';
  if (rsi > 75) dir = 'short';
  if (rsi < 25) dir = 'long';

  // ── Confidence ──
  let conf = 50;

  // 1. EMA alignment: base 8 for alignment, +0–8 scaled by spread strength
  const avgP = (ema9 + ema21) / 2 || 1;
  const emaStr = Math.abs(emaSpread) / avgP;
  const emaAligned = (dir === 'long' && emaBullish) || (dir === 'short' && !emaBullish);
  if (emaAligned) {
    conf += 8 + Math.min(8, Math.round(emaStr * 5000));  // 8–16
  } else {
    conf -= 2 + Math.min(5, Math.round(emaStr * 3000));  // -2 to -7
  }

  // 2. RSI confirmation: 0–10 scaled by distance from neutral
  if (dir === 'long') {
    if (rsi > 50 && rsi <= 70) conf += Math.round((rsi - 50) * 0.5);     // 0–10
    else if (rsi > 70) conf += Math.max(0, 10 - Math.round((rsi - 70) * 0.5)); // 10→5
    else if (rsi < 50) conf -= Math.round((50 - rsi) * 0.2);             // 0 to -4
  } else {
    if (rsi < 50 && rsi >= 30) conf += Math.round((50 - rsi) * 0.5);
    else if (rsi < 30) conf += Math.max(0, 10 - Math.round((30 - rsi) * 0.5));
    else if (rsi > 50) conf -= Math.round((rsi - 50) * 0.2);
  }

  // 3. ADX trend strength: 0–10 scaled from 15–45
  if (adx > 15) conf += Math.min(10, Math.round((adx - 15) / 3));

  // 4. Momentum: 0–6 for alignment, -0 to -3 for opposition
  if (history.length >= 10) {
    const prev = history[history.length - 10];
    const momentum = (price - prev) / (prev || 1);
    const momAligned = (dir === 'long' && momentum > 0) || (dir === 'short' && momentum < 0);
    const momStrength = Math.abs(momentum);
    if (momAligned) conf += Math.min(6, Math.round(momStrength * 1500));
    else conf -= Math.min(3, Math.round(momStrength * 800));
  }

  return { ema9, ema21, rsi, adx, dir, pct: Math.max(50, Math.min(96, Math.round(conf))), price };
}

module.exports = { scoreSeries };
