'use strict';
const analyzer = require('./analyzer');
const feed = require('./po-feed');
const signals = require('./signals');

// One scan uses the existing stream. Reuse an analysis only for the exact same
// tick and expiry, never a cached market status, payout or user selection.
const readings = new WeakMap();
feed.on('historyPoints', ({pair}) => readings.delete(feed.getPrice(pair)));

function scan({expiry, market = 'all', threshold = '85'}) {
  if (typeof expiry !== 'string' || !analyzer.EXPIRIES.map(String).includes(expiry)) return {error:'bad_expiry'};
  if (!['all','otc','regular'].includes(market)) return {error:'bad_market'};
  if (typeof threshold !== 'string' || !/^\d{2}$/.test(threshold) || +threshold < 65 || +threshold > 90) return {error:'bad_threshold'};

  const result = {expiry:+expiry, market, threshold:+threshold, checked:0, best:null, match:null,
    status:feed.connected ? 'waiting' : 'offline'};
  if (!feed.connected) return result;
  const now = feed.poNow();
  let winner;
  for (const [pair, state] of Object.entries(signals.getState())) {
    if (market !== 'all' && pair.endsWith(' OTC') !== (market === 'otc')) continue;
    if (!state.live) continue;
    const tick = feed.getPrice(pair);
    if (!tick || !(tick.time <= now && now - tick.time <= 2000)) continue;
    let cache = readings.get(tick);
    if (!cache) { cache = new Map(); readings.set(tick, cache); }
    if (!cache.has(expiry)) cache.set(expiry, analyzer.analyze(pair, +expiry, state, 200));
    const signal = cache.get(expiry);
    if (!signal.available || !Number.isInteger(signal.pct) || !['long','short'].includes(signal.direction)) continue;
    result.checked++;
    if (!winner || signal.pct > winner.score ||
        (signal.pct === winner.score && (state.payout || 0) > (winner.payout || 0))) {
      winner = {pair, expiry:+expiry, direction:signal.direction, score:signal.pct,
        payout:state.payout, quoteAgeMs:now-tick.time};
    }
  }
  if (winner) {
    result.best = winner.score;
    result.status = 'searching';
    if (winner.score >= result.threshold) {
      result.status = 'found';
      result.match = winner;
    }
  }
  return result;
}

module.exports = {scan};
