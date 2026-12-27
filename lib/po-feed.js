/**
 * PO Price Feed — persistent WebSocket connection to Pocket Option demo API.
 *
 * Connects with a fixed demo SSID (independent of user sessions) and
 * subscribes to all tracked pairs. Emits real-time price updates that
 * the signal engine uses instead of random drift.
 *
 * Env vars:
 *   PO_FEED_SSID   — demo account session ID (required to enable)
 *   PO_FEED_UID    — demo account numeric UID (default: 0)
 *   PROXY_URL, PROXY_USER, PROXY_PASS — optional residential proxy
 */
const WebSocket = require('ws');
const { HttpsProxyAgent } = require('https-proxy-agent');

const WS_URL = 'wss://demo-api-eu.po.market/socket.io/?EIO=4&transport=websocket';
const ASSET_TTL=180000;
const HEARTBEAT_MS = 25000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;

// Map our internal pair IDs → PO asset symbols
// Comprehensive list — all major/minor forex + crypto + OTC pairs available on PO
const PAIR_TO_ASSET = {
  // Major forex
  'EUR/USD': 'EURUSD', 'GBP/USD': 'GBPUSD', 'USD/JPY': 'USDJPY',
  'USD/CHF': 'USDCHF', 'AUD/USD': 'AUDUSD', 'USD/CAD': 'USDCAD',
  'NZD/USD': 'NZDUSD',
  // Cross pairs
  'EUR/GBP': 'EURGBP', 'EUR/JPY': 'EURJPY', 'EUR/AUD': 'EURAUD',
  'EUR/CAD': 'EURCAD', 'EUR/CHF': 'EURCHF', 'EUR/NZD': 'EURNZD',
  'GBP/JPY': 'GBPJPY', 'GBP/AUD': 'GBPAUD', 'GBP/CAD': 'GBPCAD',
  'GBP/CHF': 'GBPCHF', 'GBP/NZD': 'GBPNZD',
  'AUD/JPY': 'AUDJPY', 'AUD/CAD': 'AUDCAD', 'AUD/CHF': 'AUDCHF',
  'AUD/NZD': 'AUDNZD',
  'CAD/JPY': 'CADJPY', 'CAD/CHF': 'CADCHF',
  'CHF/JPY': 'CHFJPY', 'NZD/JPY': 'NZDJPY', 'NZD/CAD': 'NZDCAD',
  // Crypto
  'BTC/USD': 'BTCUSD', 'ETH/USD': 'ETHUSD',
  // OTC pairs
  'EUR/USD OTC': 'EURUSD_otc', 'EUR/GBP OTC': 'EURGBP_otc',
  'USD/CHF OTC': 'USDCHF_otc', 'GBP/USD OTC': 'GBPUSD_otc',
  'AUD/CAD OTC': 'AUDCAD_otc', 'NZD/USD OTC': 'NZDUSD_otc',
  'AUD/USD OTC': 'AUDUSD_otc', 'USD/JPY OTC': 'USDJPY_otc',
  'USD/CAD OTC': 'USDCAD_otc', 'EUR/JPY OTC': 'EURJPY_otc',
  'GBP/JPY OTC': 'GBPJPY_otc', 'CAD/CHF OTC': 'CADCHF_otc',
  'AUD/JPY OTC': 'AUDJPY_otc', 'EUR/CHF OTC': 'EURCHF_otc',
  'GBP/CAD OTC': 'GBPCAD_otc', 'GBP/CHF OTC': 'GBPCHF_otc',
  'GBP/AUD OTC': 'GBPAUD_otc', 'EUR/CAD OTC': 'EURCAD_otc',
  'NZD/JPY OTC': 'NZDJPY_otc', 'AUD/CHF OTC': 'AUDCHF_otc',
  'CHF/JPY OTC': 'CHFJPY_otc', 'CAD/JPY OTC': 'CADJPY_otc',
  'EUR/AUD OTC': 'EURAUD_otc', 'EUR/NZD OTC': 'EURNZD_otc',
  'AUD/NZD OTC': 'AUDNZD_otc', 'GBP/NZD OTC': 'GBPNZD_otc',
  'NZD/CAD OTC': 'NZDCAD_otc',
  // Exotic OTC (PO-specific)
  'USD/ARS OTC': 'USDARS_otc', 'USD/COP OTC': 'USDCOP_otc',
  'BHD/CNY OTC': 'BHDCNY_otc', 'SAR/CNY OTC': 'SARCNY_otc',
  'YER/USD OTC': 'YERUSD_otc', 'USD/MXN OTC': 'USDMXN_otc',
  'USD/ZAR OTC': 'USDZAR_otc', 'USD/SGD OTC': 'USDSGD_otc',
  'USD/HKD OTC': 'USDHKD_otc', 'USD/NOK OTC': 'USDNOK_otc',
  'USD/SEK OTC': 'USDSEK_otc', 'USD/TRY OTC': 'USDTRY_otc',
  'USD/PLN OTC': 'USDPLN_otc', 'USD/RUB OTC': 'USDRUB_otc',
};

// Reverse map: PO asset → our pair name
const ASSET_TO_PAIR = {};
for (const [pair, asset] of Object.entries(PAIR_TO_ASSET)) {
  ASSET_TO_PAIR[asset] = pair;
  // PO might send lowercase or with hash
  ASSET_TO_PAIR[asset.toLowerCase()] = pair;
  ASSET_TO_PAIR['#' + asset] = pair;
}

/**
 * Auto-detect pair name from PO asset symbol.
 * Falls back to parsing the symbol name if not in our map.
 */
function assetToPair(asset) {
  if (typeof asset !== 'string' || !asset) return null;
  const known = ASSET_TO_PAIR[asset.toLowerCase()];
  if (typeof known === 'string') return known;

  // Try to parse: XXXYYY or XXXYYY_otc, BTCUSD, etc.
  const raw = String(asset).replace(/^#/, '');
  const isOtc = /_otc$/i.test(raw);
  const base = isOtc ? raw.slice(0, -4) : raw;
  if (/^[a-z]{6}$/i.test(base)) {
    const pair = `${base.slice(0, 3)}/${base.slice(3)}`.toUpperCase();
    const name = isOtc ? `${pair} OTC` : pair;
    // Register for future lookups
    ASSET_TO_PAIR[asset] = name;
    ASSET_TO_PAIR[asset.toLowerCase()] = name;
    ASSET_TO_PAIR['#' + asset] = name;
    PAIR_TO_ASSET[name] = raw;
    return name;
  }
  return null;
}

class POFeed {
  constructor() {
    this._received = new Map();
    this._stats = { reconnects:0, stalls:0, rejected:0, updates:0, arrays:0, objects:0 };
    this.ssid = process.env.PO_FEED_SSID || '';
    this.uid = parseInt(process.env.PO_FEED_UID) || 0;
    this.ws = null;
    this.connected = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this._listeners = new Map(); // event → Set<fn>
    this._latestPrices = new Map(); // pair → { price, time }
    this._payouts = new Map(); // Only explicit percentages from asset metadata.
  }

  /** Whether the feed is configured (SSID present) */
  isConfigured() {
    return !!this.ssid;
  }

  /** Start the feed — connects and auto-reconnects. */
  start() {
    if (!this.ssid) {
      console.log('[POFeed] ⚪ Not configured — set PO_FEED_SSID for real PO prices');
      return;
    }
    console.log('[POFeed] 🟢 Starting feed');
    this._connect();
  }

  /** Stop the feed gracefully. */
  stop() {
    this.reconnectAttempts = Infinity; // prevent auto-reconnect
    this._clearTimers();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this._resetMarket();
    this._emit('disconnected',{code:1000});
    console.log('[POFeed] Stopped');
  }

  _resetMarket() {
    this.connected=false;
    this._subscribed=null;
    this._earlyAssets=[];
    this._received.clear();
    this._latestPrices.clear();
    this._payouts.clear();
    this._clockOffset=null;
    this._pendingHistories=[];
    this._lastTickAt=0;
    this._authAt=0;
    this._lastAssets=0;
  }

  status(pair, now=Date.now()) {
    if (!this.connected) return 'offline';
    const meta=this._payouts.get(pair);
    // A quote can expire. An explicit closure needs a new positive broker update.
    if (meta?.closed) return 'closed (broker)';
    if (meta && meta.expiresAt<=now) return 'closed (metadata expired)';
    const tick=this._latestPrices.get(pair);
    const age=now+(this._clockOffset||0)-tick?.time;
    if (!tick || !(age>=0 && age<=5000) || now-this._received.get(pair)>5000) return 'closed (no ticks)';
    return 'live';
  }

  diagnostics() {
    const now=Date.now();
    return {...this._stats,connected:this.connected,subscriptions:this._subscribed?.size||0,
      tickAgeMs:this._lastTickAt ? now-this._lastTickAt : null,
      assetsAgeMs:this._lastAssets ? now-this._lastAssets : null,
      payouts:Object.keys(this.getAllPayouts()).length};
  }

  _watch(now=Date.now()) {
    if (!this.ws) return;
    if (!this.connected ? now-this._openedAt>20000 : now-(this._lastTickAt||this._authAt)>45000) {
      this._stats.stalls++;
      this.ws.terminate();
      return;
    }
    // Recover a stalled catalogue even if the price stream is still moving.
    if (this.connected && this._lastAssets && now-this._lastAssets>=ASSET_TTL) {
      this._stats.stalls++;
      this.ws.terminate();
      return;
    }
    if (this.connected && now-this._lastRequest>35000 &&
        (now-this._lastAssets>35000 || [...this._payouts.values()].some(q=>q.expiresAt-now<15000))) {
      this._lastRequest=now;
      this._send('42["assets"]');
      this._send('42["getAssets"]');
    }
  }

  /** Register an event listener: 'price', 'connected', 'disconnected', 'error' */
  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
  }

  off(event, fn) {
    const s = this._listeners.get(event);
    if (s) s.delete(fn);
  }

  /** Get latest known price for a pair. */
  getPrice(pair) {
    return this._latestPrices.get(pair) || null;
  }

  /** Get payout % for a pair (e.g. 92). Returns null if unknown. */
  payoutAge(pair,now=Date.now()) {
    const meta=this._payouts.get(pair);
    return this.connected && meta && meta.expiresAt>now ? Math.floor((now-meta.time)/1000) : null;
  }

  getPayout(pair) {
    const quote = this._payouts.get(pair);
    return this.connected && quote && quote.expiresAt > Date.now() ? quote.pct : null;
  }

  /** Get all known payouts as { pair: pct } */
  getAllPayouts() {
    const out = {};
    for (const pair of this._payouts.keys()) {
      const pct = this.getPayout(pair);
      if (pct !== null) out[pair] = pct;
    }
    return out;
  }

  // ── Internal ──────────────────────────────────────────

  _emit(event, data) {
    const s = this._listeners.get(event);
    if (s) for (const fn of s) { try { fn(data); } catch (e) { console.error('[POFeed] Listener error:', e.message); } }
  }

  _connect() {
    this._clearTimers();
    this._rawLogged = 0; // log first raw frames of each connection for debugging

    const wsOpts = {
      handshakeTimeout: 15000,
      headers: {
        'Origin': 'https://pocketoption.com',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
    };

    // Residential proxy (same logic as po-bridge in server.js)
    if (process.env.PROXY_URL && process.env.PROXY_USER && process.env.PROXY_PASS) {
      let proxyUser = process.env.PROXY_COUNTRY
        ? `${process.env.PROXY_USER}__cr.${process.env.PROXY_COUNTRY}`
        : process.env.PROXY_USER;
      proxyUser += `__s.feed${Date.now()}`;
      let pUrl = process.env.PROXY_URL;
      if (!pUrl.startsWith('http://') && !pUrl.startsWith('https://')) pUrl = 'http://' + pUrl;
      const proxyUrl = pUrl.replace('://', `://${proxyUser}:${process.env.PROXY_PASS}@`);
      wsOpts.agent = new HttpsProxyAgent(proxyUrl);
      console.log('[POFeed] Using proxy, country:', process.env.PROXY_COUNTRY || 'any');
    }

    try {
      this.ws = new WebSocket(WS_URL, wsOpts);
    } catch (e) {
      console.error('[POFeed] WS create error:', e.message);
      this._scheduleReconnect();
      return;
    }

    const socket=this.ws;
    this._openedAt=Date.now();
    this.ws.on('open', () => {
      if (this.ws!==socket) return;
      this._watchTimer=setInterval(()=>this._watch(),5000);
      console.log('[POFeed] WS opened');
      // Engine.IO → send Socket.IO connect.
      // EIO4: the server sends ping '2' and we answer '3'. The client must not ping on its own.
      this._pendingBinary = null;
      this._openedAt = Date.now();
      this._earlyAssets=[];
      this._recentEvents = [];
      this._modeSeen = new Set();
      // App-level keepalive the PO web client sends periodically
      this._psTimer = setInterval(() => this._send('42["ps"]'), 20000);
      this._ticks = 0;
      this.ws.send('40');
    });

    this.ws.on('message', (raw, isBinary) => {
      if (this.ws!==socket) return;
      if (isBinary) {
        this._handleBinary(raw);
        return;
      }
      this._handleText(raw.toString());
    });

    this.ws.on('close', (code, reason) => {
      if (this.ws!==socket) return;
      this.ws=null;
      const lived = this._openedAt ? Math.round((Date.now() - this._openedAt) / 1000) : 0;
      console.log(`[POFeed] WS closed, code: ${code}, reason: ${reason?.toString() || '(none)'}, after ${lived}s, ticks: ${this._ticks || 0}, authed: ${this.connected}`);
      if (this._recentEvents?.length) console.log(`[POFeed] Last events before close: ${this._recentEvents.join(' | ')}`);
      if (this._ticks && lived>=60) this.reconnectAttempts=0;
      this._resetMarket();
      this._emit('disconnected', { code });
      this._scheduleReconnect();
    });

    this.ws.on('error', (err) => {
      console.error('[POFeed] WS error:', err.message);
      this._emit('error', err);
    });
  }

  _handleText(data) {
    // Engine.IO ping
    if (data === '2') {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send('3');
      return;
    }

    // Socket.IO connect ack → send auth
    if (data.startsWith('40')) {
      const authPayload = {
        session: this.ssid,
        isDemo: 1,
        uid: this.uid,
        platform: 2,
        isFastHistory: true,
        isOptimized: true,
      };
      this._send('42' + JSON.stringify(['auth', authPayload]));
      console.log('[POFeed] Auth sent');
      return;
    }

    // Socket.IO BINARY_EVENT: 45<N>-["event",{"_placeholder":true,"num":0}]
    // The real data arrives in the next N binary frames.
    const bin = /^45(\d+)-([\s\S]*)$/.exec(data);
    if (bin) {
      try {
        const arr = JSON.parse(bin[2]);
        this._pendingBinary = { event: arr[0], args: arr.slice(1), remaining: parseInt(bin[1]), attachments: [] };
      } catch { this._pendingBinary = null; }
      return;
    }

    if (!data.startsWith('42')) return;

    try {
      const payload = JSON.parse(data.slice(2));
      this._dispatch(payload[0], payload[1]);
    } catch {}
  }

  _dispatch(event, eventData) {
    if (event !== 'updateStream' && this._recentEvents) {
      const secs = Math.round((Date.now() - this._openedAt) / 1000);
      this._recentEvents.push(`${secs}s ${event}`);
      if (this._recentEvents.length > 6) this._recentEvents.shift();
    }
    try {
      // A client-side demo flag is not an account confirmation. Inspect only
      // explicit server metadata, never log IDs, balances or raw messages.
      if (['successauth','successupdateBalance','updateBalance','updateBalanceDemo','updateBalanceReal','updateProfile','updateUser','balance','updateAccount','updateOpenedDeals'].includes(event)) {
        const d = eventData?.data ?? eventData ?? {};
        const demo = d.isDemo === 1 || d.isDemo === true || d.isDemo === '1';
        const uid = d.uid ?? d.userId ?? d.user_id;
        const matching = this.uid > 0 && String(uid) === String(this.uid);
        const usd = d.currency === 'USD';
        if (this._modeSeen && !this._modeSeen.has(event)) {
          this._modeSeen.add(event);
          console.log('[DemoCheck]', event, 'mode', d.isDemo == null ? 'missing' : demo ? 'demo' : 'other',
            'identity', uid == null ? 'missing' : matching ? 'match' : 'other',
            'currency', d.currency == null ? 'missing' : usd ? 'USD' : 'other',
            'numericBalance', Number.isFinite(d.balance), 'nestedMode', Boolean(d.user?.isDemo || d.profile?.isDemo), 'positiveUID', this.uid>0);
        }
        this._emit('accountMode', {event, demo, matching, usd, modePresent:d.isDemo!=null,
          identityPresent:uid!=null, currencyPresent:d.currency!=null, balance:d.balance});
      }
      switch (event) {
        case 'successauth': {
          const early=this._earlyAssets || [];
          this._resetMarket();
          this.connected = true;
          this._authAt=this._lastRequest=Date.now();
          for (const packet of early) this._handlePayouts(packet.data,packet.time);
          console.log('[POFeed] ✅ Authenticated');
          // Request asset list (includes payouts)
          this._send('42' + JSON.stringify(['assets']));
          this._send('42' + JSON.stringify(['getAssets']));
          this._subscribeAll();
          this._emit('connected', eventData);
          this._send('42["updateBalance"]');
          break;
        }

        case 'updateStream':
          this._handlePriceUpdate(eventData);
          break;

        case 'candles':
          this._handleCandles(eventData);
          break;

        case 'updateHistoryNewFast':
        case 'updateHistoryNew':
        case 'loadHistoryPeriod':
        case 'loadHistoryPeriodFast':
        case 'history':
          this._handleHistory(event, eventData);
          break;

        case 'failAuth':
          console.error('[POFeed] ❌ Auth failed — check PO_FEED_SSID');
          this._resetMarket();
          this.ws?.terminate();
          this._emit('error', new Error('PO auth failed'));
          break;

        // Payout data from PO (various event names)
        case 'assets':
        case 'updateAssets':
        case 'assetsUpdated':
          this._handlePayouts(eventData);
          break;

        default:
          // Account events (notably updateClosedDeals) contain private money
          // amounts. Never derive quotes from them or log their payloads.
          break;
      }
    } catch (e) { console.error(`[POFeed] Error handling "${event}":`, e.message); }
  }

  _handleBinary(raw) {
    const buf = Buffer.from(raw);
    const p = this._pendingBinary;

    if (!p) {
      // Binary frame without a preceding 45N- header: try as plain text packet
      const text = buf.toString('utf8');
      if (text.startsWith('42') || text.startsWith('45')) this._handleText(text);
      return;
    }

    p.attachments.push(this._decodeAttachment(buf));
    p.remaining--;
    if (p.remaining > 0) return;
    this._pendingBinary = null;

    // Replace {_placeholder:true,num:i} with the decoded attachment
    const fill = (v) => (v && typeof v === 'object' && v._placeholder === true && typeof v.num === 'number')
      ? p.attachments[v.num] : v;
    const args = p.args.map(fill);
    this._dispatch(p.event, args[0]);
  }

  _decodeAttachment(buf) {
    // Attachments are usually UTF-8 JSON; some servers prefix a 0x04 byte
    for (const b of [buf, buf[0] === 4 ? buf.subarray(1) : null]) {
      if (!b) continue;
      try { return JSON.parse(b.toString('utf8')); } catch {}
    }
    return buf;
  }

  _handlePayouts(data,receivedAt=Date.now()) {
    if (!this.connected) {
      // Initial broker snapshot can precede successauth on this socket.
      if (this._earlyAssets && this._earlyAssets.length<4) this._earlyAssets.push({data,time:receivedAt});
      return;
    }
    const items=Array.isArray(data)?data:(data?.assets ?? data?.data);
    if (!Array.isArray(items)) return;
    const now=receivedAt;
    this._stats.updates++;
    for (const item of items) {
      if (!item || typeof item!=='object') continue;
      const tuple=Array.isArray(item);
      const symbol=tuple?item[1]:(item.symbol ?? item.asset ?? item.name ?? item.id);
      if (typeof symbol!=='string' || !/^#?[a-z]{6}(_otc)?$/i.test(symbol)) continue;
      const clean=symbol.replace(/^#/,'');
      // Validate before registering any new pair.
      const pair=ASSET_TO_PAIR[clean.toLowerCase()] ||
        (clean.slice(0,3)+'/'+clean.slice(3,6)).toUpperCase()+(/_otc$/i.test(clean)?' OTC':'');
      if (!pair) continue;
      const pct=tuple?item[5]:(item.payout ?? item.percentProfit);
      const flag=tuple?item[14]:(item.tradable ?? item.isOpen);
      const known=[true,false,1,0].includes(flag);
      if ((tuple && (item.length<15 || !known)) || (!tuple && flag!=null && !known)) {
        this._stats.rejected++;
        if (!this._payouts.get(pair)?.closed) this._payouts.delete(pair);
        continue;
      }
      this._stats[tuple?'arrays':'objects']++;
      const closed=flag===false || flag===0 || pct===0;
      const valid=Number.isInteger(pct) && pct>0 && pct<=100;
      if (!closed && !valid) {
        this._stats.rejected++;
        if (!this._payouts.get(pair)?.closed) this._payouts.delete(pair);
        continue;
      }
      this._lastAssets=now;
      this._payouts.set(pair,{pct:closed?null:pct,closed,time:now,expiresAt:now+ASSET_TTL});
      if (known) this._emit('listed',{pair});
      if (!closed && known) {
        assetToPair(clean);
        this._subscribe(clean);
      }
    }
  }

  _handlePriceUpdate(data) {
    // Known formats:
    //   [["EURUSD_otc", 1733951234.12, 1.08452], ...]  (PO: asset, time, price)
    //   ["EURUSD_otc", 1733951234.12, 1.08452]
    //   { asset, value, time } or array of such objects
    let updates;
    if (Array.isArray(data)) updates = typeof data[0] === 'string' ? [data] : data;
    else updates = [data];

    if (!this._loggedStream) {
      this._loggedStream = true;
      console.log('[POFeed] First updateStream:', JSON.stringify(data).substring(0, 200));
    }

    for (const u of updates) {
      if (!u) continue;
      let asset, price, time;
      if (Array.isArray(u)) {
        [asset, time, price] = u;
      } else {
        asset = u.asset || u.symbol || u.s;
        price = u.value || u.price || u.c || u.close;
        time = u.time ?? u.t;
      }
      if (typeof asset !== 'string') continue;

      if (!asset || price === undefined) continue;

      // Map PO asset name to our pair name (auto-detects unknown assets)
      const pair = assetToPair(asset);

      if (pair) {
        const entry = {
          pair,
          asset,
          price: parseFloat(price),
          time: typeof time === 'number' && time < 1e12 ? time * 1000 : time,
          open: u.open || u.o,
          high: u.high || u.h,
          low: u.low || u.l,
        };
        const now=Date.now();
        if (!this.connected || !Number.isFinite(entry.price) || entry.price<=0 ||
            !this._updateClock(entry.time,now) || entry.time<=(this._latestPrices.get(pair)?.time||0)) continue;
        if (this._pendingHistories?.length) {
          for (const [event,history] of this._pendingHistories.splice(0)) this._handleHistory(event,history);
        }
        this._received.set(pair,now);
        this._lastTickAt=now;
        this._latestPrices.set(pair, entry);
        this._ticks = (this._ticks || 0) + 1;
        this._emit('price', entry);
      }
    }
  }

  _handleCandles(data) {
    // Candle history — can be used for EMA/RSI warm-up
    if (data && data.candles && Array.isArray(data.candles)) {
      const asset = data.asset;
      const pair = assetToPair(asset);
      if (pair) {
        this._emit('candles', { pair, asset, candles: data.candles });
      }
    }
  }

  _subscribeAll() {
    this._hist={};
    this._periodRequested=new Set();
    this._subscribed=new Set();
    this._nextHistory=Date.now();
    // Prioritize assets that the initial snapshot explicitly marked tradable.
    for(const [pair,quote] of this._payouts) if(!quote.closed) this._subscribe(PAIR_TO_ASSET[pair]);
    for(const asset of Object.values(PAIR_TO_ASSET)) this._subscribe(asset);
  }

  _subscribe(asset) {
    if(!this.connected || !asset || !this._subscribed || this._subscribed.has(asset.toLowerCase())) return;
    this._subscribed.add(asset.toLowerCase());
    this._send('42'+JSON.stringify(['subscribeSymbol',asset]));
    const session=this.ws;
    const now=Date.now();
    const delay=Math.max(0,this._nextHistory-now);
    this._nextHistory=now+delay+400;
    setTimeout(()=>{
      if(this.ws===session && this.connected)
        this._send('42'+JSON.stringify(['changeSymbol',{asset,period:this._periodSec(asset)}]));
    },delay).unref();
  }

  /**
   * PO timestamps are not real UTC (observed ~2h ahead). All candle buckets
   * use PO time, so track the offset from tick timestamps.
   */
  _updateClock(poMs,now=Date.now()) {
    if (!Number.isFinite(poMs)) return false;
    const delta=poMs-now;
    const offset=this._clockOffset ?? Math.round(delta/3600000)*3600000;
    if (Math.abs(offset)>14*3600000 || offset-delta>5000 || delta>offset) return false;
    this._clockOffset=offset;
    return true;
  }

  /** Current time on PO's clock (ms). */
  poNow(now = Date.now()) { return now + (this._clockOffset || 0); }

  _requestPeriodHistory(asset) {
    if (this._periodRequested.has(asset)) return;
    this._periodRequested.add(asset);
    const period = this._periodSec(asset);
    const nowSec = Math.floor(this.poNow() / 1000);
    this._send('42' + JSON.stringify(['loadHistoryPeriod', {
      asset, period, time: nowSec, offset: period * 150,
      index: nowSec * 100 + Math.floor(Math.random() * 100),
    }]));
  }

  _periodSec(asset) { return /^(BTC|ETH)/.test(String(asset)) ? 300 : 60; }

  /** Close price from a candle in any known PO shape. */
  _candleClose(c) {
    if (Array.isArray(c)) {
      if (c.length < 5) return { time: c[0], close: c[c.length - 1] };
      // [t, open, close, high, low] vs [t, open, high, low, close]: high/low are the extremes
      const [t, a, b, x, y] = c;
      if (x >= Math.max(a, b) && y <= Math.min(a, b)) return { time: t, close: b };
      return { time: t, close: y };
    }
    if (c && typeof c === 'object') return { time: c.time ?? c.t, close: c.close ?? c.c };
    return {};
  }

  /**
   * History reply from PO. Merges every reply per pair (ticks + candles, several
   * events) and emits 'history' with closes of finished candles.
   */
  _handleHistory(event, data) {
    if (!data || typeof data !== 'object') return;
    if (this._clockOffset==null && this._pendingHistories) {
      if (this._pendingHistories.length<256) this._pendingHistories.push([event,data]);
      return;
    }
    const asset = data.asset || data.symbol;
    const pair = asset && assetToPair(asset);

    this._loggedHistoryEvents = this._loggedHistoryEvents || new Set();
    if (!this._loggedHistoryEvents.has(event)) {
      this._loggedHistoryEvents.add(event);
      const candles = Array.isArray(data.candles) ? data.candles : Array.isArray(data.data) ? data.data : [];
      console.log(`[POFeed] History "${event}": ticks=${(data.history || []).length}, candles=${candles.length}, candle sample: ${JSON.stringify(candles.slice(0, 2)).substring(0, 160)}`);
    }
    if (!pair) return;

    const periodMs = this._periodSec(asset) * 1000;
    const toMs = (t) => (t < 1e12 ? t * 1000 : t);
    const points = []; // [timeMs, price], processed in time order → last in bucket = close

    for (const c of [].concat(data.candles || [], Array.isArray(data.data) ? data.data : [])) {
      const { time, close } = this._candleClose(c);
      if (Number.isFinite(time) && Number.isFinite(close)) points.push([toMs(time), close, 0]);
    }
    for (const t of (Array.isArray(data.history) ? data.history : [])) {
      const time = Array.isArray(t) ? t[0] : t?.time;
      const price = Array.isArray(t) ? t[1] : (t?.price ?? t?.value);
      if (Number.isFinite(time) && Number.isFinite(price)) points.push([toMs(time), price, 1]);
    }
    if (!points.length) return;
    // Ticks after candles at the same time so they win
    points.sort((a, b) => a[0] - b[0] || a[2] - b[2]);

    // Raw price points for on-demand analysis: ticks as-is, candles as their close at close time
    const candleMs = (Number(data.period) || this._periodSec(asset)) * 1000;
    const cutoff=this.poNow();
    this._emit('historyPoints', {
      pair,
      // third element: 0 = tick, else the candle size in ms
      points: points.filter(([ms,,isTick])=>ms+(isTick?0:candleMs)<=cutoff).map(([ms, price, isTick]) => isTick ? [ms, price, 0] : [ms + candleMs - 1, price, candleMs]),
    });

    // Once the recent history is in and the clock is known, ask for older candles
    if (event.startsWith('updateHistoryNew') && this._clockOffset != null) this._requestPeriodHistory(asset);

    const merged = this._hist[pair] || (this._hist[pair] = new Map());
    for (const [ms, price, isTick] of points) if (ms+(isTick?0:candleMs)<=cutoff) merged.set(Math.floor(ms / periodMs), price);

    const openBucket = Math.floor(this.poNow() / periodMs);
    const sorted = [...merged.entries()].filter(e => e[0] < openBucket).sort((a, b) => a[0] - b[0]);
    if (!sorted.length) return;

    // Only history that reaches up to now counts; old candles behind a gap would
    // make indicators describe a market from hours ago.
    const newest = sorted[sorted.length - 1][0];
    if (openBucket - newest > 3) {
      console.log(`[POFeed] ${pair}: history ignored (${event}), newest candle ${Math.round((openBucket - newest) * periodMs / 60000)} min old`);
      return;
    }
    // Keep the contiguous run ending at the newest candle (gaps up to 2 candles allowed)
    let start = sorted.length - 1;
    while (start > 0 && sorted[start][0] - sorted[start - 1][0] <= 3) start--;
    const run = sorted.slice(start);
    if (run.length < 2) return;
    this._emit('history', { pair, closes: run.map(e => e[1]), lastBucket: newest, source: event });
  }

  _send(data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(data);
    }
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send('2');
      }
    }, HEARTBEAT_MS);
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
  }

  _clearTimers() {
    clearInterval(this._watchTimer);
    if (this._psTimer) { clearInterval(this._psTimer); this._psTimer = null; }
    this._stopHeartbeat();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  _scheduleReconnect() {
    this._clearTimers();
    if (this.reconnectAttempts >= 100) {
      console.error('[POFeed] Max reconnect attempts reached');
      return;
    }
    this._stats.reconnects++;
    this.reconnectAttempts++;
    const delay = Math.min(RECONNECT_BASE_MS * Math.pow(1.5, this.reconnectAttempts), RECONNECT_MAX_MS);
    console.log(`[POFeed] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }
}

// Singleton
const feed = new POFeed();

// Expose pair maps for signal engine
feed.PAIR_TO_ASSET = PAIR_TO_ASSET;
feed.ASSET_TO_PAIR = ASSET_TO_PAIR;
feed.assetToPair = assetToPair;
feed.getAllPairs = () => Object.keys(PAIR_TO_ASSET);

module.exports = feed;
