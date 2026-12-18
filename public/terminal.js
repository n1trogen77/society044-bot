'use strict';

const $ = id => document.getElementById(id);
const tokenKey = 's044_token';
const userKey = 's044_user';
const apiBase = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname) || location.hostname.includes('railway.app')
  ? location.origin
  : 'https://society044-bot-production.up.railway.app';

const routes = {
  '#/terminal': ['home', 'welcomeView', 'Обзор'],
  '#/signals': ['signals', 'chat-signals', 'Сигналы'],
  '#/chat/analysis': ['analysis', 'chat-analysis', 'AI-анализ'],
  '#/martingale': ['martingale', 'chat-martingale', 'Калькулятор'],
  '#/socials': ['socials', 'chat-socials', 'Сообщество'],
};
const aliases = { '#/chat/signals': '#/signals', '#/chat/martingale': '#/martingale', '#/chat/socials': '#/socials' };
let activeView;
let lastRoute;
let nextAfterLogin;
let sessionRevision = 0;

function renderRoute() {
  const hash = location.hash;
  const route = aliases[hash] || hash;
  const authPage = route === '#/login' || route === '#/register';
  const page = routes[route];
  if (page && !localStorage.getItem(tokenKey)) {
    nextAfterLogin = route;
    location.replace('#/login');
    return;
  }
  if (!page && !authPage && route.startsWith('#/chat/')) {
    location.replace('#/terminal');
    return;
  }
  const visible = page ? $(page[1]) : authPage ? $('form-' + route.slice(2)) : $('landing');
  $('landing').hidden = Boolean(page || authPage);
  $('authView').hidden = !authPage;
  $('terminal').hidden = !page;
  for (const section of document.querySelectorAll('.view, .auth-form')) section.hidden = section !== visible;

  activeView = page?.[0];
  document.title = (page?.[2] || (authPage ? (route === '#/login' ? 'Вход' : 'Регистрация') : 'AI Trading Terminal')) + ' — SOCIETY 044';

  if (page) {
    $('topbarPair').textContent = page[2];
    for (const link of document.querySelectorAll('.nav-link')) {
      if (link.dataset.nav === activeView) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    let email;
    try { email = JSON.parse(localStorage.getItem(userKey))?.email; } catch { /* Older sessions may have no profile. */ }
    const account = document.querySelector('.account-email');
    account.textContent = email || 'Society 044';
    account.title = account.textContent;
    refreshMarket();
  }

  if (route === '#faq') {
    $('faq').scrollIntoView();
  } else if (route !== lastRoute && (page || authPage || lastRoute?.startsWith('#/'))) {
    window.scrollTo(0, 0);
    const heading = visible.querySelector('h1');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }
  if (!page && !authPage) drawDemoChart();
  lastRoute = route;
}

function endSession(route) {
  sessionRevision++;
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(userKey);
  $('form-login').reset();
  $('form-register').reset();
  $('login-error').textContent = '';
  $('reg-error').textContent = '';
  resetAnalysis();
  clearSignal();
  selectedPair = null;
  selectedExpiry = null;
  $('pairSearch').value = '';
  renderPairLists();
  renderSignalControls();
  location.hash = route;
  renderRoute();
}

async function api(path, { method = 'GET', body, privateRoute = false } = {}) {
  const token = localStorage.getItem(tokenKey);
  const revision = sessionRevision;
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiBase + path, { method, headers, body: body && JSON.stringify(body) });
  if (response.status === 401 && privateRoute && revision === sessionRevision) {
    nextAfterLogin = aliases[location.hash] || location.hash;
    endSession('#/login');
    $('login-error').textContent = 'Сессия истекла. Войдите снова.';
    throw new Error('session_expired');
  }
  if (response.status === 413) return { error: 'image_too_large' };
  return response.json();
}

const authErrors = {
  invalid_credentials: 'Неверный email или пароль',
  invalid_code: 'Неверный инвайт-код',
  email_taken: 'Этот email уже зарегистрирован',
  missing_fields: 'Заполните все поля',
  password_too_short: 'Пароль — минимум 6 символов',
  server_error: 'Ошибка сервера — попробуйте позже',
};

async function submitAuth(event) {
  event.preventDefault();
  const register = event.currentTarget.id === 'form-register';
  const prefix = register ? 'reg' : 'login';
  const error = $(prefix + '-error');
  const button = $(prefix + '-btn');
  if (button.disabled) return;
  const email = $(prefix + '-email').value.trim();
  const password = $(prefix + '-pass').value;
  const inviteCode = $('reg-code').value.trim();
  error.textContent = '';
  if (!email || !password || (register && !inviteCode)) {
    error.textContent = authErrors.missing_fields;
    return;
  }
  if (register && password.length < 6) {
    error.textContent = authErrors.password_too_short;
    return;
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = register ? 'Создаём аккаунт…' : 'Входим…';
  try {
    const data = await api(register ? '/api/register' : '/api/login', {
      method: 'POST',
      body: register ? { email, password, inviteCode } : { email, password },
    });
    if (data.ok && data.token) {
      localStorage.setItem(tokenKey, data.token);
      localStorage.setItem(userKey, JSON.stringify({ id: data.userId, email }));
      event.target.reset();
      location.hash = routes[nextAfterLogin] ? nextAfterLogin : '#/terminal';
      nextAfterLogin = null;
    } else {
      error.textContent = authErrors[data.error] || (register ? 'Ошибка регистрации' : authErrors.invalid_credentials);
    }
  } catch {
    error.textContent = authErrors.server_error;
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

$('form-login').addEventListener('submit', submitAuth);
$('form-register').addEventListener('submit', submitAuth);
for (const button of document.querySelectorAll('.logout')) {
  button.addEventListener('click', () => {
    if (localStorage.getItem(tokenKey)) api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
    nextAfterLogin = null;
    endSession('#/');
  });
}

const statusLabels = { live: 'Открыт', closed: 'Закрыт', warming: 'Загрузка', offline: 'Нет связи' };
const expiries = new Map([[15, '15 сек'], [30, '30 сек'], [60, '1 мин'], [120, '2 мин'], [300, '5 мин']]);
const signalErrors = {
  market_closed: 'Рынок по этой паре сейчас закрыт.',
  warming_up: 'Недостаточно данных для этого времени сделки. Попробуйте через минуту.',
  offline: 'Нет связи с котировками. Попробуйте чуть позже.',
  unknown_pair: 'Пара недоступна.',
  bad_expiry: 'Это время сделки не поддерживается.',
};

let pairs = [];
let feed = 'loading';
let marketRequest;
let selectedPair;
let selectedExpiry;
let signalBusy = false;
let signalTimer;

function marketStatus(raw) {
  if (raw?.live) return 'live';
  if (String(raw?.status).startsWith('closed')) return 'closed';
  if (String(raw?.status).startsWith('warming')) return 'warming';
  return 'offline';
}

function statusText(status) {
  const span = document.createElement('span');
  span.className = 'market-state ' + status;
  span.textContent = statusLabels[status];
  return span;
}

function emptyText(text, className = 'empty-state') {
  const p = document.createElement('p');
  p.className = className;
  p.textContent = text;
  return p;
}

function renderMarket() {
  const live = pairs.filter(pair => pair.status === 'live');
  const state = $('feedState');
  state.dataset.state = live.length ? 'live' : feed;
  const message = feed === 'loading' ? 'Проверяем котировки…' : feed === 'offline' ? 'Котировки недоступны' : 'Нет открытых пар';
  state.lastElementChild.textContent = live.length ? 'Пары доступны' : message;
  $('openTotal').textContent = feed === 'ready' ? live.length : '—';
  $('otcTotal').textContent = feed === 'ready' ? live.filter(pair => pair.otc).length : '—';
  $('pairTotal').textContent = feed === 'ready' ? pairs.length : '—';
  const rows = pairs.slice(0, 8).map(pair => {
    const open = pair.status === 'live';
    const row = document.createElement(open ? 'a' : 'div');
    row.className = 'market-row';
    if (open) {
      row.href = '#/signals';
      row.addEventListener('click', () => {
        $('pairSearch').value = '';
        selectPair(pair.id, false);
      });
    }
    const name = document.createElement('span');
    name.textContent = pair.id;
    const payout = document.createElement('span');
    payout.textContent = open && typeof pair.payout === 'number' && pair.payout > 0 ? pair.payout + '%' : '—';
    row.append(name, payout, statusText(pair.status));
    return row;
  });
  const container = $('marketRows');
  container.replaceChildren(...(rows.length ? rows : [emptyText(feed === 'ready' ? 'Список валютных пар пока пуст.' : message, 'empty-row')]));
}

function renderPairLists() {
  const search = $('pairSearch').value.trim().toUpperCase();
  const focusedPair = document.activeElement?.dataset.pair;
  for (const [id, otc] of [['sxPairsMarket', false], ['sxPairsOtc', true]]) {
    const matches = pairs.filter(pair => pair.otc === otc && pair.id.toUpperCase().includes(search));
    const list = $(id);
    const buttons = matches.map(pair => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'sx-pair';
      button.dataset.pair = pair.id;
      button.disabled = pair.status !== 'live';
      button.setAttribute('aria-pressed', String(pair.id === selectedPair));
      const name = document.createElement('strong');
      name.textContent = pair.id;
      button.append(name, statusText(pair.status));
      button.addEventListener('click', () => selectPair(pair.id));
      return button;
    });
    const message = feed === 'loading' ? 'Загрузка пар…' : feed === 'offline' ? 'Нет связи с сервером.' : search ? 'Совпадений нет.' : 'Нет доступных инструментов.';
    list.replaceChildren(...(buttons.length ? buttons : [emptyText(message, 'pair-empty')]));
    buttons.find(button => button.dataset.pair === focusedPair && !button.disabled)?.focus({ preventScroll: true });
  }
}

$('pairSearch').addEventListener('input', renderPairLists);

function selectPair(pair, fromList = true) {
  if (selectedPair !== pair) clearSignal();
  selectedPair = pair;
  renderPairLists();
  renderSignalControls();
  if (fromList && matchMedia('(max-width: 780px)').matches) {
    $('expiryLabel').scrollIntoView({ block: 'center' });
    ($('sxTf').querySelector('[aria-pressed="true"]') || $('sxTf').firstElementChild)?.focus({ preventScroll: true });
  }
}

function renderSignalControls() {
  $('selectedPair').textContent = selectedPair || '—';
  for (const button of $('sxTf').children) button.setAttribute('aria-pressed', String(Number(button.dataset.expiry) === selectedExpiry));
  const ready = selectedPair && selectedExpiry;
  $('sxGo').disabled = Boolean(!ready || signalBusy);
  $('sxGo').textContent = signalBusy ? 'Анализируем…' : ready ? 'Получить сигнал' : selectedPair ? 'Выберите время сделки' : 'Выберите пару';
}

for (const [value, label] of expiries) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.dataset.expiry = value;
  button.addEventListener('click', () => {
    if (selectedExpiry !== value) clearSignal();
    selectedExpiry = value;
    renderSignalControls();
  });
  $('sxTf').append(button);
}

async function refreshMarket() {
  if (marketRequest) return marketRequest;
  $('refreshMarket').disabled = true;
  marketRequest = (async () => {
    try {
      const response = await fetch(apiBase + '/api/signals', { signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('market_unavailable');
      const { signals } = await response.json();
      if (!signals || typeof signals !== 'object' || Array.isArray(signals)) throw new Error('market_unavailable');
      pairs = Object.entries(signals).map(([id, raw]) => ({ id, otc: id.includes('OTC'), status: marketStatus(raw), payout: raw?.payout }));
      pairs.sort((a, b) => Number(b.status === 'live') - Number(a.status === 'live') || a.id.localeCompare(b.id));
      feed = 'ready';
    } catch {
      pairs = [];
      feed = 'offline';
    } finally {
      if (feed === 'ready' && !pairs.some(pair => pair.id === selectedPair && pair.status === 'live')) selectedPair = null;
      if (feed === 'offline') selectedPair = null;
      renderMarket();
      renderPairLists();
      renderSignalControls();
      $('refreshMarket').disabled = false;
      marketRequest = null;
    }
  })();
  return marketRequest;
}

$('refreshMarket').addEventListener('click', refreshMarket);
setInterval(() => {
  if (!document.hidden && (activeView === 'home' || activeView === 'signals')) refreshMarket();
}, 15000);

function clearSignal() {
  clearInterval(signalTimer);
  $('sxResult').replaceChildren(emptyText('Выберите открытую пару и время сделки, чтобы запросить сигнал.'));
}

function fmtPrice(pair, value) {
  if (typeof value !== 'number') return '—';
  return value.toFixed(pair.startsWith('BTC') ? 2 : pair.includes('JPY') ? 3 : 5);
}

function rsiText(value) {
  if (typeof value !== 'number') return '—';
  if (value >= 70) return value + ' — перекупленность';
  if (value <= 30) return value + ' — перепроданность';
  if (value > 55) return value + ' — перевес покупателей';
  if (value < 45) return value + ' — перевес продавцов';
  return value + ' — нейтрально';
}

function timeLabel(seconds) {
  return expiries.get(seconds) || seconds + ' сек';
}

const clock = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

function renderReading({ direction, pair, confidence, details, note }) {
  const reading = document.createElement('div');
  reading.className = 'reading ' + direction;
  const head = document.createElement('div');
  head.className = 'reading-title';
  const title = document.createElement('strong');
  title.className = 'reading-direction';
  title.textContent = { long: 'CALL ↑', short: 'PUT ↓', neutral: 'Ждите' }[direction];
  const subject = document.createElement('small');
  subject.textContent = pair + (Number.isFinite(confidence) ? ' · Уверенность ' + confidence + '%' : '');
  head.append(title, subject);
  reading.append(head);

  const indicators = document.createElement('ul');
  indicators.className = 'reading-details';
  for (const [label, value] of details) {
    if (value == null || value === '') continue;
    const item = document.createElement('li');
    if (label) {
      const strong = document.createElement('b');
      item.className = 'reading-line';
      strong.textContent = label;
      item.append(strong);
    }
    const content = document.createElement('span');
    content.textContent = String(value);
    item.append(content);
    indicators.append(item);
  }
  if (indicators.childElementCount) reading.append(indicators);
  if (note) reading.append(emptyText(note, 'reading-note'));
  return reading;
}

function renderSignal(signal) {
  const { pair, expiry, pct, ema9, ema21, price, rsi, support, resistance, candleSec } = signal;
  const weak = pct < 65;
  const emaUp = ema9 > ema21;
  const card = document.createElement('div');
  card.className = 'sx-card';
  card.append(renderReading({
    direction: weak ? 'neutral' : signal.direction === 'long' ? 'long' : 'short',
    pair: pair + ' · Сделка ' + timeLabel(expiry),
    confidence: pct,
    details: [
      ['Цена', fmtPrice(pair, price)],
      ['EMA 9 / 21', fmtPrice(pair, ema9) + (emaUp ? ' > ' : ' < ') + fmtPrice(pair, ema21) + (emaUp ? ' · рост' : ' · снижение')],
      ['RSI', rsiText(rsi)],
      ['Поддержка / сопротивление', fmtPrice(pair, support) + ' / ' + fmtPrice(pair, resistance)],
      ['Свечи анализа', candleSec + ' сек'],
    ],
    note: weak ? 'Слабый сигнал. Вход не рекомендуется.' : 'Вход сейчас · экспирация ' + timeLabel(expiry),
  }));
  const time = clock.format(new Date(signal.generatedAt || Date.now()));
  const stamp = emptyText('Получен в ' + time, 'sx-valid');
  card.append(stamp);
  $('sxResult').replaceChildren(card);
  clearInterval(signalTimer);
  if (weak) return;

  const deadline = Date.now() + Math.min(30, Math.max(5, Math.round(expiry / 3))) * 1000;
  stamp.setAttribute('aria-live', 'off');
  function updateCountdown() {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left > 0) {
      stamp.textContent = 'Получен в ' + time + ' · Актуален ещё ' + left + ' сек';
      return;
    }
    clearInterval(signalTimer);
    card.classList.add('stale');
    stamp.setAttribute('aria-live', 'polite');
    stamp.textContent = 'Сигнал устарел — запросите новый';
  }
  updateCountdown();
  signalTimer = setInterval(updateCountdown, 1000);
}

$('sxGo').addEventListener('click', async () => {
  if (signalBusy || !selectedPair || !selectedExpiry) return;
  const pair = selectedPair;
  const expiry = selectedExpiry;
  const revision = sessionRevision;
  signalBusy = true;
  clearInterval(signalTimer);
  $('sxResult').replaceChildren(emptyText('Анализируем котировки…'));
  renderSignalControls();
  try {
    const signal = await api('/api/signal?' + new URLSearchParams({ pair, expiry }), { privateRoute: true });
    if (revision !== sessionRevision || pair !== selectedPair || expiry !== selectedExpiry) return;
    if (signal.available) renderSignal(signal);
    else {
      $('sxResult').replaceChildren(emptyText(signalErrors[signal.reason] || 'Сигнал сейчас недоступен.'));
      if (signal.reason === 'market_closed') refreshMarket();
    }
  } catch {
    if (revision === sessionRevision && pair === selectedPair && expiry === selectedExpiry) {
      $('sxResult').replaceChildren(emptyText('Нет соединения с сервером.'));
    }
  } finally {
    signalBusy = false;
    renderSignalControls();
    if (activeView === 'signals' && revision === sessionRevision && pair === selectedPair && expiry === selectedExpiry) {
      $('sxResult').parentElement.scrollIntoView({ block: 'nearest' });
    }
  }
});

const fileTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
// The JSON endpoint accepts 12 MiB. Keep base64 and JSON within that limit.
const maxImageBytes = 9 * 1024 * 1024 - 1024;
let attachment;
let analyzing = false;
let fileRevision = 0;

function renderAttachment() {
  $('chartPreviewBar').hidden = !attachment;
  if (attachment) {
    $('chartPreviewImg').src = attachment.data;
    $('chartPreviewName').textContent = attachment.name;
  } else {
    $('chartPreviewImg').removeAttribute('src');
    $('chartPreviewName').textContent = '';
  }
  $('chatAnalysisSend').disabled = !attachment || analyzing;
  $('chatAnalysisSend').textContent = analyzing ? 'Анализируем…' : 'Проанализировать ↗';
}

function resetAnalysis() {
  fileRevision++;
  attachment = null;
  analyzing = false;
  $('chartError').textContent = '';
  $('analysisMsgs').replaceChildren($('analysisEmpty'));
  $('analysisEmpty').hidden = false;
  renderAttachment();
}

$('attachChart').addEventListener('click', () => $('chartFileInput').click());
$('removeChart').addEventListener('click', () => {
  fileRevision++;
  attachment = null;
  $('chartError').textContent = '';
  renderAttachment();
  $('attachChart').focus();
});
$('chartFileInput').addEventListener('change', event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (!file) return;
  const currentFile = ++fileRevision;
  const error = $('chartError');
  error.textContent = '';
  if (!fileTypes.has(file.type)) {
    error.textContent = 'Выберите изображение в формате PNG, JPG или WEBP.';
    return;
  }
  if (file.size > maxImageBytes) {
    error.textContent = 'Изображение слишком большое. Максимальный размер — 8,9 МБ.';
    return;
  }
  const reader = new FileReader();
  reader.onload = () => {
    if (currentFile !== fileRevision) return;
    attachment = { data: reader.result, type: file.type, name: file.name };
    renderAttachment();
  };
  reader.onerror = () => {
    if (currentFile === fileRevision) error.textContent = 'Не удалось прочитать файл. Выберите его снова.';
  };
  reader.readAsDataURL(file);
});

function addAnalysisMessage(type, contents) {
  $('analysisEmpty').hidden = true;
  const chat = $('analysisMsgs');
  const message = document.createElement('div');
  message.className = 'cm ' + type;
  const avatar = document.createElement('div');
  avatar.className = 'cm-ava';
  if (type === 'ai') {
    avatar.className = 'fur';
    avatar.setAttribute('aria-hidden', 'true');
  } else avatar.hidden = true;
  const wrap = document.createElement('div');
  wrap.className = 'cm-wrap';
  const bubble = document.createElement('div');
  bubble.className = 'cm-bubble';
  bubble.append(contents);
  wrap.append(bubble, emptyText(clock.format(new Date()), 'cm-time'));
  message.append(avatar, wrap);
  chat.append(message);
  chat.scrollTop = chat.scrollHeight;
  if (contents.classList.contains('analysis-answer')) {
    const first = chat.querySelectorAll('.analysis-answer').length === 1;
    avatar.classList.add(contents.dataset.tone);
    if (first && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      const area = chat.getBoundingClientRect();
      const box = avatar.getBoundingClientRect();
      const x = area.left + (area.width - box.width) / 2 - box.left;
      const y = area.top + (area.height - box.height) / 2 - box.top;
      avatar.animate([
        { transform: 'translate(' + x + 'px,' + y + 'px) scale(3)', filter: 'none' },
        { transform: 'none', filter: 'none', offset: .6 },
        { transform: 'none', filter: getComputedStyle(avatar).filter }
      ], {duration: 1450, easing: 'ease-in-out'});
      wrap.animate([{opacity: 0, transform: 'translateY(8px)'}, {opacity: 1, transform: 'none'}],
        {duration: 360, delay: 610, fill: 'backwards'});
    }
  }
  return message;
}

function renderAnalysis(analysis) {
  const dir = String(analysis.direction || '').toUpperCase();
  const weak = (analysis.confidence || 0) < 65 && dir !== 'NEUTRAL';
  const up = ['CALL', 'LONG', 'BUY', 'UP'].includes(dir);
  const down = ['PUT', 'SHORT', 'SELL', 'DOWN'].includes(dir);
  const tone = weak || !(up || down) ? 'neutral' : up ? 'long' : 'short';
  const answer = document.createElement('div');
  answer.className = 'analysis-answer ' + tone;
  answer.dataset.tone = tone;
  const header = emptyText('Society AI', 'signature');
  header.append(emptyText([analysis.pair, analysis.timeframe].filter(Boolean).join(' · '), 'instrument'));
  const signal = tone === 'neutral' ? 'Нет чёткого сигнала' : up ? '↗ ВВЕРХ' : '↘ ВНИЗ';
  const ind = analysis.indicators || {};
  const prose = [analysis.reasoning].filter(Boolean);
  if (Array.isArray(ind)) prose.push(...ind);
  else {
    if (ind.rsi != null && !/RSI/i.test(prose.join(' '))) prose.push('RSI — ' + ind.rsi);
    const labels = {trend:'Тренд', ema:'EMA', patterns:'Паттерны', support:'Поддержка', resistance:'Сопротивление', volume:'Объём', additional:''};
    for (const [key,label] of Object.entries(labels)) {
      const value = Array.isArray(ind[key]) ? ind[key].join(', ') : ind[key];
      if (value && !String(analysis.reasoning || '').includes(String(value))) prose.push(label ? label + ' — ' + value : value);
    }
  }
  const text = prose.map(s => String(s).trim()).filter(Boolean).map(s => /[.!?]$/.test(s) ? s : s + '.').join(' ')
    .replace(/\b(CALL|UP)\b/g, 'ВВЕРХ').replace(/\b(PUT|DOWN)\b/g, 'ВНИЗ');
  answer.append(header, emptyText(signal, 'reading-direction'), emptyText(text, 'explanation'));
  const timing = [analysis.expiry && 'Экспирация ' + analysis.expiry, analysis.optimal_entry && 'Вход ' + analysis.optimal_entry].filter(Boolean);
  if (timing.length) answer.append(emptyText(timing.join(' · '), 'reading-note'));
  return answer;
}

$('chatAnalysisSend').addEventListener('click', async () => {
  if (!attachment || analyzing) return;
  const submitted = attachment;
  const revision = sessionRevision;
  analyzing = true;
  renderAttachment();
  const image = document.createElement('img');
  image.className = 'cm-img-preview';
  image.alt = 'Загруженный график';
  image.src = submitted.data;
  addAnalysisMessage('user', image);
  const loading = addAnalysisMessage('ai', emptyText('Анализируем график…', 'reading-note'));
  try {
    const data = await api('/api/analysis', {
      method: 'POST', privateRoute: true,
      body: { image: submitted.data.split(',')[1], mediaType: submitted.type },
    });
    if (revision !== sessionRevision) return;
    loading.remove();
    if (data.ok && data.analysis) {
      if (attachment === submitted) attachment = null;
      addAnalysisMessage('ai', renderAnalysis(data.analysis));
    } else {
      const error = { ai_not_configured: 'AI-анализ сейчас недоступен.', image_too_large: 'Сервер отклонил размер изображения.' }[data.error];
      addAnalysisMessage('ai', emptyText(error || data.message || 'Не удалось проанализировать график.', 'reading-note'));
    }
  } catch {
    if (revision !== sessionRevision) return;
    loading.remove();
    addAnalysisMessage('ai', emptyText('Ошибка соединения с сервером.', 'reading-note'));
  } finally {
    if (revision === sessionRevision) {
      analyzing = false;
      renderAttachment();
    }
  }
});

const presets = {
  safe: [1, 92, 2.0, 5],
  standard: [1, 92, 2.2, 7],
  aggressive: [1, 92, 2.5, 10],
  custom: [1, 92, 2.1, 7],
};
const calculatorInputs = ['mgBet', 'mgPayout', 'mgMulti', 'mgSteps'];

function highlightPreset(preset) {
  for (const button of $('mgPresets').children) button.setAttribute('aria-pressed', String(button.dataset.preset === preset));
}

function calcMartingale() {
  const invalid = calculatorInputs.map($).find(field => !field.validity.valid);
  $('mgError').textContent = invalid ? invalid.labels[0].textContent + ' — ' + invalid.validationMessage : '';
  if (invalid) {
    $('mgResult').replaceChildren();
    return;
  }
  const bet = parseFloat($('mgBet').value) || 1;
  const payout = Math.max(1, parseFloat($('mgPayout').value) || 92);
  const multi = Math.max(1.1, parseFloat($('mgMulti').value) || 2.1);
  const steps = Math.min(15, Math.max(1, parseInt($('mgSteps').value, 10) || 7));
  let rows = '';
  let totalInvested = 0;
  let currentBet = bet;
  for (let step = 1; step <= steps; step++) {
    if (step > 1) currentBet = Math.ceil((currentBet * multi) * 100) / 100;
    totalInvested += currentBet;
    const winReturn = currentBet + (currentBet * (payout / 100));
    const netProfit = winReturn - totalInvested;
    rows += '<tr><td>' + step + '</td><td>$' + currentBet.toFixed(2) + '</td><td>$' + totalInvested.toFixed(2)
      + '</td><td>$' + winReturn.toFixed(2) + '</td><td class="' + (netProfit >= 0 ? 'mg-win">+$' : 'mg-loss">−$')
      + Math.abs(netProfit).toFixed(2) + '</td></tr>';
  }
  $('mgResult').innerHTML = '<div class="mg-summary"><div class="mg-stat"><span class="mg-stat-label">Макс. ставка · шаг ' + steps
    + '</span><strong class="mg-stat-val">$' + currentBet.toFixed(2) + '</strong></div>'
    + '<div class="mg-stat"><span class="mg-stat-label">Сумма ставок</span><strong class="mg-stat-val">$' + totalInvested.toFixed(2)
    + '</strong></div></div><div class="mg-table-wrap" tabindex="0" role="region" aria-label="Таблица ставок"><table class="mg-table">'
    + '<thead><tr><th scope="col">Шаг</th><th scope="col">Ставка</th><th scope="col">Всего</th><th scope="col">Возврат</th><th scope="col">Итог</th></tr></thead>'
    + '<tbody>' + rows + '</tbody></table></div><p class="mg-warn">Итог учитывает предыдущие потери. Если проиграть все шаги, потеряете всю сумму ставок.</p>';
}

$('mgPresets').addEventListener('click', event => {
  const preset = event.target.dataset.preset;
  if (!preset) return;
  calculatorInputs.forEach((id, index) => { $(id).value = presets[preset][index]; });
  highlightPreset(preset);
  calcMartingale();
});
$('mgForm').addEventListener('input', () => {
  highlightPreset('custom');
  calcMartingale();
});
$('mgForm').addEventListener('click', event => {
  const step = event.target.dataset.step;
  if (!step) return;
  const input = event.target.parentElement.querySelector('input');
  if (step === '1') input.stepUp();
  else input.stepDown();
  input.dispatchEvent(new Event('input', { bubbles: true }));
});
$('mgForm').addEventListener('submit', event => {
  event.preventDefault();
  calcMartingale();
  const summary = $('mgResult').querySelector('.mg-summary');
  if (!summary) {
    $('mgForm').querySelector(':invalid')?.focus();
    return;
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('mgResult').scrollIntoView({ block: 'nearest', behavior: reduced ? 'instant' : 'smooth' });
  if (!reduced) summary.animate([{backgroundColor: '#ffffff12'}, {backgroundColor: 'transparent'}], 550);
});
calcMartingale();

function drawDemoChart() {
  const canvas = $('chartBg');
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height) return;
  const scale = Math.min(devicePixelRatio || 1, 2);
  canvas.width = width * scale;
  canvas.height = height * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.scale(scale, scale);

  const left = 14;
  const right = width - 63;
  const top = 14;
  const bottom = height - 31;
  const plotWidth = right - left;
  const plotHeight = bottom - top;
  const min = 1.074;
  const max = 1.094;
  const toY = value => top + (max - value) / (max - min) * plotHeight;
  const closes = [76, 80, 78, 82, 81, 85, 84, 87, 88, 85, 81, 83, 87, 89, 87, 91, 90, 92, 88, 87, 89, 85, 86, 88, 91, 89, 93, 92, 95, 92, 97, 96, 101, 98, 102, 105, 103, 106, 110, 108, 107, 111, 109, 113, 111, 114, 110, 112];
  const price = n => 1.079 + (n - 76) * .00029;
  const step = plotWidth / (closes.length + 2);
  const last = price(closes.at(-1));
  const endY = toY(last);

  ctx.font = '10px Consolas, monospace';
  ctx.textBaseline = 'middle';
  ctx.lineWidth = 1;
  function line(x1, y1, x2, y2, color) {
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  for (let row = 0; row <= 5; row++) {
    const y = top + row * plotHeight / 5;
    line(left, y, right, y, '#242429');
    ctx.fillStyle = '#9c9ca8';
    if (Math.abs(y - endY) > 14) ctx.fillText((max - row * (max - min) / 5).toFixed(4), right + 8, y);
  }
  for (let column = 0; column <= 4; column++) {
    const x = left + column * plotWidth / 4;
    line(x, top, x, bottom, '#242429');
    ctx.fillStyle = '#9c9ca8';
    ctx.fillText(['09:30', '09:42', '09:54', '10:06', '10:18'][column], x - (column ? 13 : 0), bottom + 16);
  }
  for (const [index, close] of closes.entries()) {
    const open = index ? closes[index - 1] + (index % 3 - 1) * .75 : 73;
    const x = left + (index + 1) * step;
    const color = close >= open ? '#a6a6b0' : '#595963';
    const wick = (2 + index % 4) * .55;
    line(x, toY(price(Math.max(open, close) + wick)), x, toY(price(Math.min(open, close) - wick)), color);
    ctx.fillStyle = color;
    ctx.fillRect(x - step * .29, Math.min(toY(price(open)), toY(price(close))), step * .58, Math.max(1, Math.abs(toY(price(open)) - toY(price(close)))));
  }
  ctx.setLineDash([3, 4]);
  line(left, endY, right, endY, '#6d6d79');
  ctx.setLineDash([]);
  ctx.fillStyle = '#bdbdc7';
  ctx.fillRect(right + 3, endY - 8, 52, 16);
  ctx.fillStyle = '#151518';
  ctx.fillText(last.toFixed(4), right + 9, endY);
}

new ResizeObserver(drawDemoChart).observe($('chartBg'));
renderPairLists();
renderSignalControls();
window.addEventListener('hashchange', renderRoute);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('authView').hidden) location.hash = '#/';
});
if ((!location.hash || location.hash === '#') && localStorage.getItem(tokenKey)) location.replace('#/terminal');
renderRoute();
