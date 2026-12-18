'use strict';

const API = '';


// ── Tab Switching ───────────────────────────────
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(button => {
      button.classList.toggle('active', button === tab);
      button.setAttribute('aria-pressed', String(button === tab));
    });
    const target = tab.dataset.tab;
    document.getElementById('loginForm').style.display = target === 'login' ? '' : 'none';
    document.getElementById('registerForm').style.display = target === 'register' ? '' : 'none';
  });
});

// ── Auth ────────────────────────────────────────
document.getElementById('loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const errEl = document.getElementById('loginError');
  errEl.classList.remove('show');

  try {
    const res = await fetch(API + '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: fd.get('email'),
        password: fd.get('password'),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    loadDashboard();
  } catch (err) {
    errEl.textContent = errorMsg(err.message);
    errEl.classList.add('show');
  }
});

document.getElementById('registerForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const errEl = document.getElementById('registerError');
  errEl.classList.remove('show');

  try {
    const res = await fetch(API + '/api/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: fd.get('email'),
        password: fd.get('password'),
        inviteCode: fd.get('inviteCode'),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    loadDashboard();
  } catch (err) {
    errEl.textContent = errorMsg(err.message);
    errEl.classList.add('show');
  }
});

document.getElementById('logoutBtn').addEventListener('click', async () => {
  await fetch(API + '/api/logout', { method: 'POST' });
  document.getElementById('dashboard').style.display = 'none';
  document.getElementById('authScreen').style.display = '';
  document.getElementById('logoutBtn').hidden = true;
  document.getElementById('userEmail').textContent = '';
  document.getElementById('poPassword').value = '';
  showPoDisconnected();
});

// ── Dashboard Load ──────────────────────────────
async function loadDashboard() {
  try {
    const res = await fetch(API + '/api/me');
    if (!res.ok) return;
    const me = await res.json();

    document.getElementById('authScreen').style.display = 'none';
    document.getElementById('dashboard').style.display = '';
    document.getElementById('userEmail').textContent = me.email;
    document.getElementById('logoutBtn').hidden = false;

    // PO connection status
    if (me.poConnected) {
      showPoConnected();
    } else {
      showPoDisconnected();
    }

    // Load stats
    loadStats();
    loadTrades();

  } catch (e) {
    // Not logged in
  }
}

async function loadStats() {
  try {
    const res = await fetch(API + '/api/trade/stats');
    const s = await res.json();
    document.getElementById('tradesCount').textContent = s.total || 0;
    if (s.total > 0) {
      const wr = ((s.wins / s.total) * 100).toFixed(1);
      document.getElementById('winrateValue').textContent = wr + '%';
      document.getElementById('winrateValue').className = 'value ' + (parseFloat(wr) >= 50 ? 'green' : 'red');
    } else {
      document.getElementById('winrateValue').textContent = '—';
      document.getElementById('winrateValue').className = '';
    }
    const pnl = s.totalPnl || 0;
    document.getElementById('pnlValue').textContent = (pnl >= 0 ? '+' : '') + '$' + pnl.toFixed(2);
    document.getElementById('pnlValue').className = 'value ' + (pnl >= 0 ? 'green' : 'red');
  } catch (e) {}
}

async function loadTrades() {
  try {
    const res = await fetch(API + '/api/trade/history?limit=20');
    const { trades } = await res.json();
    const list = document.getElementById('tradeList');

    if (!trades || trades.length === 0) {
      list.innerHTML = '<tr><td colspan="4">Нет сделок</td></tr>';
      return;
    }

    list.replaceChildren(...trades.map(trade => {
      const row = document.createElement('tr');
      const pnl = trade.pnl == null ? '—' : (trade.pnl >= 0 ? '+' : '') + '$' + trade.pnl.toFixed(2);
      const cells = [
        [trade.asset, ''],
        [trade.direction.toUpperCase(), trade.direction],
        ['$' + trade.amount, ''],
        [pnl, trade.result || ''],
      ];
      for (const [value, className] of cells) {
        const cell = row.insertCell();
        cell.textContent = value;
        cell.className = className;
      }
      return row;
    }));
  } catch (e) {}
}

// ── PO Connection ───────────────────────────────
document.getElementById('poConnectBtn').addEventListener('click', async () => {
  const email = document.getElementById('poEmail').value;
  const password = document.getElementById('poPassword').value;
  const errEl = document.getElementById('poError');
  const btn = document.getElementById('poConnectBtn');

  if (!email || !password) {
    errEl.textContent = 'Введите email и пароль от PO';
    errEl.classList.add('show');
    return;
  }

  errEl.classList.remove('show');
  btn.disabled = true;
  btn.textContent = 'Подключение...';

  try {
    // Step 1: Start Puppeteer login
    let res = await fetch(API + '/api/po/start-login', { method: 'POST' });
    let data = await res.json();
    if (!data.ok) throw new Error(data.message || 'Failed to start');

    // Show screenshot
    if (data.screenshot) showScreenshot(data.screenshot);

    // Step 2: Submit credentials
    btn.textContent = 'Авторизация...';
    res = await fetch(API + '/api/po/submit-credentials', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    data = await res.json();

    if (data.screenshot) showScreenshot(data.screenshot);

    if (data.error === 'captcha_needed') {
      errEl.textContent = 'Требуется капча. Попробуйте позже или используйте другой IP.';
      errEl.classList.add('show');
      btn.disabled = false;
      btn.textContent = 'Подключить';
      return;
    }

    if (!data.ok && data.error !== 'captcha_needed') {
      throw new Error(data.message || data.error);
    }

    // Step 3: Extract SSID
    btn.textContent = 'Извлечение токена...';
    res = await fetch(API + '/api/po/extract-ssid', { method: 'POST' });
    data = await res.json();

    if (!data.ok) throw new Error(data.message || 'Could not extract SSID');

    showPoConnected();
    loadStats();

  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.add('show');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Подключить';
  }
});

document.getElementById('poDisconnectBtn')?.addEventListener('click', async () => {
  const button = document.getElementById('poDisconnectBtn');
  const error = document.getElementById('poDisconnectError');
  button.disabled = true;
  error.classList.remove('show');
  try {
    const response = await fetch(API + '/api/po/disconnect', { method: 'POST' });
    if (!response.ok) throw new Error('disconnect_failed');
    showPoDisconnected();
  } catch {
    error.textContent = 'Не удалось отключить аккаунт. Попробуйте ещё раз.';
    error.classList.add('show');
  } finally {
    button.disabled = false;
  }
});

function showPoConnected() {
  document.getElementById('poPassword').value = '';
  document.getElementById('screenshotPreview').style.display = 'none';
  document.getElementById('screenshotImg').removeAttribute('src');
  document.getElementById('poDot').classList.add('connected');
  document.getElementById('poStatusText').textContent = 'Подключен';
  document.getElementById('poLoginSection').style.display = 'none';
  document.getElementById('poConnectedSection').style.display = '';
}

function showPoDisconnected() {
  document.getElementById('poDot').classList.remove('connected');
  document.getElementById('poStatusText').textContent = 'Не подключен';
  document.getElementById('poLoginSection').style.display = '';
  document.getElementById('poConnectedSection').style.display = 'none';
}

function showScreenshot(base64) {
  const preview = document.getElementById('screenshotPreview');
  document.getElementById('screenshotImg').src = 'data:image/jpeg;base64,' + base64;
  preview.style.display = '';
}

// ── Helpers ─────────────────────────────────────
function errorMsg(code) {
  const map = {
    invalid_credentials: 'Неверный email или пароль',
    email_taken: 'Email уже зарегистрирован',
    invalid_code: 'Недействительный инвайт-код',
    missing_fields: 'Заполните все поля',
    password_too_short: 'Пароль минимум 6 символов',
  };
  return map[code] || code;
}

// ── Init ────────────────────────────────────────
loadDashboard();
