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
const HEARTBEAT_MS = 25000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;

// Map our internal pair IDs → PO asset symbols
const PAIR_TO_ASSET = {
  'EUR/USD':     'EURUSD',
  'GBP/JPY':     'GBPJPY',
  'BTC/USD':     'BTCUSD',
  'USD/JPY':     'USDJPY',
  'AUD/USD':     'AUDUSD',
  'EUR/USD OTC': 'EURUSD_otc',
  'EUR/GBP OTC': 'EURGBP_otc',
  'USD/CHF OTC': 'USDCHF_otc',
  'GBP/USD OTC': 'GBPUSD_otc',
  'AUD/CAD OTC': 'AUDCAD_otc',
};

// Reverse map: PO asset → our pair name
const ASSET_TO_PAIR = {};
for (const [pair, asset] of Object.entries(PAIR_TO_ASSET)) {
  ASSET_TO_PAIR[asset] = pair;
  // PO might send lowercase or with hash
  ASSET_TO_PAIR[asset.toLowerCase()] = pair;
  ASSET_TO_PAIR['#' + asset] = pair;
}

class POFeed {
  constructor() {
    this.ssid = process.env.PO_FEED_SSID || '';
    this.uid = parseInt(process.env.PO_FEED_UID) || 0;
    this.ws = null;
    this.connected = false;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this._listeners = new Map(); // event → Set<fn>
    this._latestPrices = new Map(); // pair → { price, time }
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
    console.log('[POFeed] 🟢 Starting feed, uid:', this.uid);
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
    this.connected = false;
    console.log('[POFeed] Stopped');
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

  // ── Internal ──────────────────────────────────────────

  _emit(event, data) {
    const s = this._listeners.get(event);
    if (s) for (const fn of s) { try { fn(data); } catch (e) { console.error('[POFeed] Listener error:', e.message); } }
  }

  _connect() {
    this._clearTimers();
    this._rawLogged = 0; // log first raw frames of each connection for debugging

    const wsOpts = {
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

    this.ws.on('open', () => {
      console.log('[POFeed] WS opened');
      // Engine.IO → send Socket.IO connect.
      // EIO4: the server sends ping '2' and we answer '3'. The client must not ping on its own.
      this._pendingBinary = null;
      this._openedAt = Date.now();
      this._ticks = 0;
      this.ws.send('40');
    });

    this.ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        this._handleBinary(raw);
        return;
      }
      this._handleText(raw.toString());
    });

    this.ws.on('close', (code, reason) => {
      const lived = this._openedAt ? Math.round((Date.now() - this._openedAt) / 1000) : 0;
      console.log(`[POFeed] WS closed, code: ${code}, reason: ${reason?.toString() || '(none)'}, after ${lived}s, ticks: ${this._ticks || 0}, authed: ${this.connected}`);
      this.connected = false;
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

    // Debug: set PO_FEED_DEBUG=1 to log raw non-price frames
    if (process.env.PO_FEED_DEBUG && (this._rawLogged || 0) < 30 && !data.includes('"updateStream"')) {
      this._rawLogged = (this._rawLogged || 0) + 1;
      console.log('[POFeed] RAW:', data.substring(0, 300));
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
      console.log('[POFeed] Auth sent, uid:', this.uid);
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
    try {
      switch (event) {
        case 'successauth':
          this.connected = true;
          this.reconnectAttempts = 0;
          console.log('[POFeed] ✅ Authenticated');
          this._subscribeAll();
          this._emit('connected', eventData);
          break;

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
          this.connected = false;
          this._emit('error', new Error('PO auth failed'));
          break;

        default:
          // Log unknown events for debugging (first time only)
          if (!this._seenEvents) this._seenEvents = new Set();
          if (process.env.PO_FEED_DEBUG && !this._seenEvents.has(event)) {
            this._seenEvents.add(event);
            console.log('[POFeed] Event:', event, typeof eventData === 'object' ? JSON.stringify(eventData).substring(0, 120) : '');
          }
      }
    } catch {}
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
        time = u.time || u.t || Date.now();
      }
      if (typeof asset !== 'string') continue;

      if (!asset || price === undefined) continue;

      // Map PO asset name to our pair name
      const pair = ASSET_TO_PAIR[asset] || ASSET_TO_PAIR[asset.toUpperCase()] || null;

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
      const pair = ASSET_TO_PAIR[asset] || ASSET_TO_PAIR[asset?.toUpperCase()] || null;
      if (pair) {
        this._emit('candles', { pair, asset, candles: data.candles });
      }
    }
  }

  _subscribeAll() {
    const assets = Object.values(PAIR_TO_ASSET);
    console.log('[POFeed] Subscribing to', assets.length, 'assets');
    for (const asset of assets) {
      this._send('42' + JSON.stringify(['subscribeSymbol', asset]));
    }
    // Ask for recent history so indicators warm up without waiting 35 candles.
    // changeSymbol makes PO reply with the chart history for that asset.
    assets.forEach((asset, i) => {
      setTimeout(() => {
        const period = asset.startsWith('BTC') ? 300 : 60;
        this._send('42' + JSON.stringify(['changeSymbol', { asset, period }]));
      }, i * 300);
    });
  }

  /** History reply from PO. Emits 'history' with closes of finished candles. */
  _handleHistory(event, data) {
    if (!data || typeof data !== 'object') return;
    const asset = data.asset || data.symbol;
    const pair = asset && (ASSET_TO_PAIR[asset] || ASSET_TO_PAIR[String(asset).toUpperCase()]);

    if (!this._loggedHistory) {
      this._loggedHistory = true;
      console.log(`[POFeed] History event "${event}" keys: ${Object.keys(data).join(',')} sample: ${JSON.stringify(data).substring(0, 200)}`);
    }
    if (!pair) return;

    const period = (Number(data.period) || (asset.startsWith('BTC') ? 300 : 60)) * 1000;
    const buckets = new Map(); // bucket → close

    // Ticks: [[time, price], ...]
    for (const t of (Array.isArray(data.history) ? data.history : [])) {
      const time = Array.isArray(t) ? t[0] : t?.time;
      const price = Array.isArray(t) ? t[1] : (t?.price ?? t?.value);
      if (!Number.isFinite(time) || !Number.isFinite(price)) continue;
      buckets.set(Math.floor((time < 1e12 ? time * 1000 : time) / period), price);
    }
    // Candles: [time, open, close, high, low] or {time, close}
    if (!buckets.size) {
      for (const c of (Array.isArray(data.candles) ? data.candles : [])) {
        const time = Array.isArray(c) ? c[0] : c?.time;
        const close = Array.isArray(c) ? c[2] : c?.close;
        if (!Number.isFinite(time) || !Number.isFinite(close)) continue;
        buckets.set(Math.floor((time < 1e12 ? time * 1000 : time) / period), close);
      }
    }
    if (buckets.size < 2) return;

    const sorted = [...buckets.entries()].sort((a, b) => a[0] - b[0]);
    sorted.pop(); // last bucket is the still-open candle
    this._emit('history', { pair, closes: sorted.map(e => e[1]), lastBucket: sorted[sorted.length - 1][0] });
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
    this._stopHeartbeat();
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  _scheduleReconnect() {
    this._clearTimers();
    if (this.reconnectAttempts >= 100) {
      console.error('[POFeed] Max reconnect attempts reached');
      return;
    }
    this.reconnectAttempts++;
    const delay = Math.min(RECONNECT_BASE_MS * Math.pow(1.5, this.reconnectAttempts), RECONNECT_MAX_MS);
    console.log(`[POFeed] Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})`);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }
}

// Singleton
const feed = new POFeed();

module.exports = feed;
