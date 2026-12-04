const WebSocket = require('ws');
const { query, getOne } = require('./db');

const PO_WS_URL = 'wss://ws2.pocketoption.com/socket.io/?EIO=4&transport=websocket';

// Active trading sessions: userId → TradingSession
const tradingSessions = new Map();

class TradingSession {
  constructor(userId, ssid, isDemo = true) {
    this.userId = userId;
    this.ssid = ssid;
    this.isDemo = isDemo;
    this.ws = null;
    this.connected = false;
    this.balance = 0;
    this.assets = {};
    this.openDeals = new Map();
    this.listeners = new Set(); // Client WS connections for live updates
    this.reconnectAttempts = 0;
    this.maxReconnectAttempts = 5;
    this.heartbeatInterval = null;
  }

  /**
   * Connect to PO WebSocket
   */
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(PO_WS_URL);

      const timeout = setTimeout(() => {
        reject(new Error('WS connection timeout'));
        this.ws.close();
      }, 15000);

      this.ws.on('open', () => {
        clearTimeout(timeout);
        // Socket.IO handshake
        this.ws.send('40');
        this.startHeartbeat();
      });

      this.ws.on('message', (raw) => {
        const data = raw.toString();
        this.handleMessage(data, resolve);
      });

      this.ws.on('close', () => {
        this.connected = false;
        this.stopHeartbeat();
        this.broadcast({ type: 'disconnected' });
        this.tryReconnect();
      });

      this.ws.on('error', (err) => {
        clearTimeout(timeout);
        if (!this.connected) reject(err);
      });
    });
  }

  /**
   * Handle incoming PO WebSocket messages
   */
  handleMessage(data, onConnect) {
    // Socket.IO protocol
    if (data === '2') {
      this.ws.send('3'); // Pong
      return;
    }

    if (data.startsWith('40')) {
      // Connection acknowledged — send auth
      this.sendEvent('auth', {
        session: this.ssid,
        isDemo: this.isDemo ? 1 : 0,
        uid: this.visitorId(),
      });
      return;
    }

    if (!data.startsWith('42')) return;

    try {
      const payload = JSON.parse(data.slice(2));
      const [event, eventData] = payload;

      switch (event) {
        case 'successauth':
          this.connected = true;
          this.reconnectAttempts = 0;
          if (eventData?.balance !== undefined) {
            this.balance = eventData.balance;
          }
          if (onConnect) onConnect();
          this.broadcast({ type: 'connected', balance: this.balance });
          this.updateLastActive();
          break;

        case 'balanceUpdated':
          this.balance = eventData;
          this.broadcast({ type: 'balance', balance: this.balance });
          break;

        case 'updateStream':
          // Price updates — forward to clients
          this.broadcast({ type: 'price', data: eventData });
          break;

        case 'openDealResult':
          this.handleOpenDeal(eventData);
          break;

        case 'closeDealResult':
          this.handleCloseDeal(eventData);
          break;

        case 'failAuth':
          this.connected = false;
          this.broadcast({ type: 'auth_failed' });
          break;
      }
    } catch (e) {
      // Ignore parse errors for non-JSON messages
    }
  }

  /**
   * Send a Socket.IO event
   */
  sendEvent(event, data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(`42${JSON.stringify([event, data])}`);
    }
  }

  /**
   * Open a trade (buy/sell)
   */
  openTrade({ asset, amount, direction, expiry }) {
    if (!this.connected) {
      return { ok: false, error: 'not_connected' };
    }

    const tradeData = {
      asset,
      amount,
      action: direction, // 'call' or 'put'
      isDemo: this.isDemo ? 1 : 0,
      requestId: Date.now(),
      optionType: 100, // turbo
      time: expiry, // seconds
    };

    this.sendEvent('openDeal', tradeData);

    // Store pending trade
    this.openDeals.set(tradeData.requestId, {
      asset,
      direction,
      amount,
      expiry,
      requestId: tradeData.requestId,
      openedAt: new Date().toISOString(),
    });

    return { ok: true, requestId: tradeData.requestId };
  }

  async handleOpenDeal(data) {
    await query(
      'INSERT INTO trades (user_id, asset, direction, amount, expiry) VALUES ($1, $2, $3, $4, $5)',
      [this.userId, data.asset, data.action, data.amount, data.time]
    );
    this.broadcast({ type: 'trade_opened', data });
  }

  async handleCloseDeal(data) {
    const result = data.profit > 0 ? 'win' : data.profit < 0 ? 'loss' : 'tie';
    const pnl = data.profit || 0;

    // Find the latest unclosed trade for this user and close it
    const trade = await getOne(
      'SELECT id FROM trades WHERE user_id = $1 AND closed_at IS NULL ORDER BY opened_at DESC LIMIT 1',
      [this.userId]
    );

    if (trade) {
      await query(
        'UPDATE trades SET result = $1, pnl = $2, closed_at = NOW() WHERE id = $3',
        [result, pnl, trade.id]
      );
    }

    this.broadcast({ type: 'trade_closed', data: { ...data, result, pnl } });
  }

  /**
   * Subscribe to asset price stream
   */
  subscribeAsset(asset) {
    this.sendEvent('subscribeSymbol', asset);
  }

  /**
   * Broadcast to all connected client WebSockets
   */
  broadcast(msg) {
    const json = JSON.stringify(msg);
    for (const client of this.listeners) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(json);
      }
    }
  }

  /**
   * Add a client WS listener
   */
  addListener(ws) {
    this.listeners.add(ws);
    ws.on('close', () => this.listeners.delete(ws));

    // Send current state
    ws.send(JSON.stringify({
      type: 'state',
      connected: this.connected,
      balance: this.balance,
    }));
  }

  startHeartbeat() {
    this.heartbeatInterval = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.send('2');
      }
    }, 25000);
  }

  stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  tryReconnect() {
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.broadcast({ type: 'reconnect_failed' });
      return;
    }
    this.reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 30000);
    setTimeout(() => this.connect().catch(() => {}), delay);
  }

  async updateLastActive() {
    await query(
      'UPDATE po_sessions SET last_active = NOW() WHERE user_id = $1',
      [this.userId]
    );
  }

  visitorId() {
    return `s044_${this.userId}_${Date.now()}`;
  }

  async disconnect() {
    this.stopHeartbeat();
    this.maxReconnectAttempts = 0; // Prevent reconnect
    if (this.ws) this.ws.close();
    this.listeners.clear();
  }
}

/**
 * Start or get trading session for user
 */
async function getOrCreateSession(userId) {
  if (tradingSessions.has(userId)) {
    const session = tradingSessions.get(userId);
    if (session.connected) return session;
  }

  const stored = await getOne(
    "SELECT ssid, is_demo FROM po_sessions WHERE user_id = $1 AND status = 'active'",
    [userId]
  );

  if (!stored) return null;

  const session = new TradingSession(userId, stored.ssid, !!stored.is_demo);
  tradingSessions.set(userId, session);

  await session.connect();
  return session;
}

/**
 * Get existing session (no auto-create)
 */
function getSession(userId) {
  return tradingSessions.get(userId) || null;
}

/**
 * Close all sessions (graceful shutdown)
 */
async function closeAll() {
  for (const [, session] of tradingSessions) {
    await session.disconnect();
  }
  tradingSessions.clear();
}

module.exports = { TradingSession, getOrCreateSession, getSession, closeAll };
