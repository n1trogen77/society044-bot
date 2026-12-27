'use strict';

const $ = id => document.getElementById(id);
const tokenKey = 's044_token';
const userKey = 's044_user';
const apiBase = location.origin;
const homeTitle = document.title;
const routes = {
  '#/profile': ['profile', 'profileView', 'Профиль'],
  '#/terminal': ['home', 'welcomeView', 'Обзор'],
  '#/signals': ['signals', 'chat-signals', 'Сигналы'],
  '#/demo': ['demo','demoView','Демо 24 ч'],
  '#/scanner': ['scanner', 'scannerView', 'Сканер'],
  '#/chat/analysis': ['analysis', 'chat-analysis', 'AI-анализ'],
  '#/martingale': ['martingale', 'chat-martingale', 'Калькулятор позиций'],
  '#/socials': ['socials', 'chat-socials', 'Соцсети'],
};
const aliases = { '#/chat/signals': '#/signals', '#/chat/martingale': '#/martingale', '#/chat/socials': '#/socials' };
const authRoutes = ['#/login', '#/register', '#/reset'];
const authTitles = { '#/login': 'Вход', '#/register': 'Регистрация', '#/reset': 'Восстановление пароля' };
let activeView;
let lastRoute;
let nextAfterLogin;
let sessionRevision = 0;
let sessionUser = null;
function identify(userId,email) {
  sessionUser={id:userId,email};
  localStorage.setItem(userKey,JSON.stringify(sessionUser));
  document.dispatchEvent(new Event('terminal-session'));
}

function renderRoute() {
  if ($('pairSheet').open) $('pairSheet').close();
  const hash = location.hash;
  const route = aliases[hash] || hash;
  const authPage = authRoutes.includes(route);
  const page = routes[route];
  $('demoNav').hidden=String(sessionUser?.id)!=='1';
  if(route==='#/demo'&&sessionUser&&$('demoNav').hidden){ location.replace('#/terminal');return }
  if (page && !sessionUser) {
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
  if (activeView === 'signals' && starredOnly && mobilePairs.matches) requestAnimationFrame(() => {
    if(activeView === 'signals' && !pairSheet.open) openPairs();
  });
  if (page && lastRoute !== route && !authRoutes.includes(lastRoute) && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
    visible.animate([{opacity:0,transform:'translateY(8px)'},{opacity:1,transform:'none'}],{duration:320,easing:'ease-out'});
  }
  const viewTitle = page?.[2] || authTitles[route];
  document.title = viewTitle ? viewTitle + ' — SOCIETY 044' : homeTitle;

  if (page) {
    $('topbarPair').textContent = page[2];
    for (const link of document.querySelectorAll('.nav-link')) {
      if (link.dataset.nav === activeView) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    const {email,id}=sessionUser;
    const account = document.querySelector('.account-email');
    account.textContent = email || 'Society 044';
    account.title = account.textContent;
    $('userNumber').textContent=id??'—';
    copyId.disabled=id==null;
    $('userMail').textContent=account.textContent;
    $('starCount').textContent=favorites().size;
    if(activeView==='profile') playCard();
    if(authRoutes.includes(lastRoute)){
      if(!matchMedia('(prefers-reduced-motion: reduce)').matches)
        [document.querySelector('.sidebar'),document.querySelector('.workspace-bar'),visible,...visible.querySelectorAll('.hub .row')].forEach((el,i)=>el.animate([{opacity:0,transform:'translateY(12px)'},{opacity:1,transform:'none'}],{duration:520,delay:i*92,easing:'ease-out',fill:'backwards'}));
    }
    refreshMarket();
  }

  if (route === '#faq') {
    $('faq').scrollIntoView();
  } else if (route !== lastRoute && (page || authPage || lastRoute?.startsWith('#/'))) {
    window.scrollTo({ top: 0, behavior: 'instant' });
    const heading = visible.querySelector('h1');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
  }

  lastRoute = route;
}

function endSession(route) {
  sessionRevision++;
  sessionUser=null;
  showStars(false);
  $('userMail').textContent=$('userNumber').textContent='';
  localStorage.removeItem(tokenKey);
  localStorage.removeItem(userKey);
  document.dispatchEvent(new Event('terminal-session'));
  $('form-login').reset();
  $('form-register').reset();
  $('form-reset').reset();
  $('login-error').textContent = '';
  $('reg-error').textContent = '';
  $('reset-error').textContent = '';
  regPending = null; resetEmail = null;
  showRegStep(false); showResetStep(false);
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

async function api(path, { method = 'GET', body, privateRoute = false, signal } = {}) {
  const token = localStorage.getItem(tokenKey);
  const revision = sessionRevision;
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(apiBase + path, {
    method, headers, body: body && JSON.stringify(body), cache:'no-store',
    signal: signal || AbortSignal.timeout(path==='/api/analysis'?70000:15000),
    keepalive:path==='/api/logout'
  });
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
  password_too_short: 'Пароль — минимум 8 символов',
  password_too_long: 'Пароль — максимум 128 символов',
  invalid_email: 'Проверьте email',
  rate_limited: 'Слишком много попыток. Подождите несколько минут или восстановите пароль.',
  code_invalid: 'Неверный код',
  code_expired: 'Код истёк или уже использован. Запросите новый.',
  code_cooldown: 'Новый код можно запросить чуть позже',
  mail_unavailable: 'Не удалось отправить письмо. Попробуйте через пару минут.',
  mail_disabled: 'Восстановление через почту пока недоступно. Напишите менеджеру в Telegram: @society044',
  server_error: 'Ошибка сервера — попробуйте позже',
};

let regPending = null;   // { email, password, inviteCode } while waiting for the email code
let resetEmail = null;   // email while waiting for the reset code
const cooldowns = {};

function finishLogin(data, email, form) {
  localStorage.setItem(tokenKey, data.token);
  sessionRevision++;
  identify(data.userId, email);
  form.reset();
  location.hash = routes[nextAfterLogin] ? nextAfterLogin : '#/terminal';
  nextAfterLogin = null;
}

async function withBusy(button, busyText, task) {
  if (button.disabled) return;
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  try { await task(); }
  finally {
    button.disabled = false;
    if (button.textContent === busyText) button.textContent = label;
  }
}

function codeError(data) {
  if (data.error === 'code_invalid' && data.attemptsLeft != null) return 'Неверный код. Осталось попыток: ' + data.attemptsLeft;
  return authErrors[data.error] || authErrors.server_error;
}

function startCooldown(id, seconds) {
  const button = $(id);
  const label = 'Отправить код ещё раз';
  clearInterval(cooldowns[id]);
  let left = Math.max(1, Math.round(seconds));
  const tick = () => {
    if (left <= 0) {
      clearInterval(cooldowns[id]);
      button.disabled = false;
      button.textContent = label;
      return;
    }
    button.disabled = true;
    button.textContent = label + ' · ' + left + ' с';
    left--;
  };
  tick();
  cooldowns[id] = setInterval(tick, 1000);
}

function otp(id) { return $(id).value.replace(/\D/g, ''); }

function showRegStep(codeStep) {
  $('reg-step1').hidden = codeStep;
  $('reg-step2').hidden = !codeStep;
  $('reg-btn').textContent = codeStep ? 'Подтвердить' : 'Создать аккаунт';
  if (codeStep) {
    const note = $('reg-verify-note');
    note.textContent = 'Мы отправили 6-значный код на ';
    const b = document.createElement('b');
    b.textContent = regPending.email;
    note.append(b, '. Введите его, чтобы завершить регистрацию. Не видите письмо — проверьте «Спам».');
    $('reg-otp').value = '';
    $('reg-otp').focus();
  }
}

function showResetStep(codeStep) {
  $('reset-step1').hidden = codeStep;
  $('reset-step2').hidden = !codeStep;
  $('reset-btn').textContent = codeStep ? 'Сменить пароль' : 'Отправить код';
  const lead = $('reset-lead');
  if (codeStep) {
    lead.textContent = 'Если аккаунт с адресом ';
    const b = document.createElement('b');
    b.textContent = resetEmail;
    lead.append(b, ' существует, мы отправили на него код. Введите код и придумайте новый пароль.');
    $('reset-otp').value = '';
    $('reset-pass').value = '';
    $('reset-otp').focus();
  } else {
    lead.textContent = 'Введите email аккаунта — пришлём код для смены пароля.';
  }
}

async function submitLogin(event) {
  event.preventDefault();
  const error = $('login-error');
  const email = $('login-email').value.trim();
  const password = $('login-pass').value;
  error.textContent = '';
  if (!email || !password) { error.textContent = authErrors.missing_fields; return; }
  await withBusy($('login-btn'), 'Входим…', async () => {
    try {
      const data = await api('/api/login', { method: 'POST', body: { email, password } });
      if (data.ok && data.token) finishLogin(data, email, event.target);
      else error.textContent = authErrors[data.error] || authErrors.invalid_credentials;
    } catch { error.textContent = authErrors.server_error; }
  });
}

async function requestRegisterCode() {
  return api('/api/register', { method: 'POST', body: { email: regPending.email, password: regPending.password, inviteCode: regPending.inviteCode } });
}

async function submitRegister(event) {
  event.preventDefault();
  const error = $('reg-error');
  const form = event.target;
  error.textContent = '';

  if (regPending) {
    const code = otp('reg-otp');
    if (code.length !== 6) { error.textContent = 'Введите 6 цифр из письма'; return; }
    await withBusy($('reg-btn'), 'Проверяем…', async () => {
      try {
        const data = await api('/api/register/confirm', { method: 'POST', body: { email: regPending.email, code } });
        if (data.ok && data.token) {
          const email = regPending.email;
          regPending = null;
          showRegStep(false);
          finishLogin(data, email, form);
        } else {
          error.textContent = codeError(data);
          if (data.error === 'invalid_code' || data.error === 'email_taken') {
            regPending = null;
            showRegStep(false);
            error.textContent = authErrors[data.error];
          }
        }
      } catch { error.textContent = authErrors.server_error; }
    });
    return;
  }

  const email = $('reg-email').value.trim();
  const password = $('reg-pass').value;
  const inviteCode = $('reg-code').value.trim().toUpperCase();
  if (!email || !password || !inviteCode) { error.textContent = authErrors.missing_fields; return; }
  if (password.length < 8) { error.textContent = authErrors.password_too_short; return; }
  await withBusy($('reg-btn'), 'Создаём аккаунт…', async () => {
    try {
      const data = await api('/api/register', { method: 'POST', body: { email, password, inviteCode } });
      if (data.ok && data.token) {
        finishLogin(data, email, form);
      } else if (data.ok && data.verify) {
        regPending = { email: data.email || email, password, inviteCode };
        showRegStep(true);
        startCooldown('reg-resend', 60);
      } else {
        error.textContent = authErrors[data.error] || 'Ошибка регистрации';
        if (data.error === 'code_cooldown' && regPending == null && data.retryAfter) {
          error.textContent = 'Код уже отправлен. Повторно — через ' + data.retryAfter + ' с';
        }
      }
    } catch { error.textContent = authErrors.server_error; }
  });
}

async function submitReset(event) {
  event.preventDefault();
  const error = $('reset-error');
  const form = event.target;
  error.textContent = '';

  if (!resetEmail) {
    const email = $('reset-email').value.trim();
    if (!email) { error.textContent = authErrors.missing_fields; return; }
    await withBusy($('reset-btn'), 'Отправляем…', async () => {
      try {
        const data = await api('/api/password/forgot', { method: 'POST', body: { email } });
        if (data.ok) {
          resetEmail = email;
          showResetStep(true);
          startCooldown('reset-resend', 60);
        } else error.textContent = authErrors[data.error] || authErrors.server_error;
      } catch { error.textContent = authErrors.server_error; }
    });
    return;
  }

  const code = otp('reset-otp');
  const password = $('reset-pass').value;
  if (code.length !== 6) { error.textContent = 'Введите 6 цифр из письма'; return; }
  if (password.length < 8) { error.textContent = authErrors.password_too_short; return; }
  await withBusy($('reset-btn'), 'Сохраняем…', async () => {
    try {
      const data = await api('/api/password/reset', { method: 'POST', body: { email: resetEmail, code, password } });
      if (data.ok && data.token) {
        const email = resetEmail;
        resetEmail = null;
        showResetStep(false);
        finishLogin(data, email, form);
      } else error.textContent = codeError(data);
    } catch { error.textContent = authErrors.server_error; }
  });
}

$('form-login').addEventListener('submit', submitLogin);
$('form-register').addEventListener('submit', submitRegister);
$('form-reset').addEventListener('submit', submitReset);

$('reg-resend').addEventListener('click', async () => {
  if (!regPending) return;
  const error = $('reg-error');
  error.textContent = '';
  try {
    const data = await requestRegisterCode();
    if (data.ok && data.verify) { startCooldown('reg-resend', 60); error.textContent = ''; $('reg-otp').focus(); }
    else if (data.retryAfter) { startCooldown('reg-resend', data.retryAfter); }
    else error.textContent = authErrors[data.error] || authErrors.server_error;
  } catch { error.textContent = authErrors.server_error; }
});
$('reg-back').addEventListener('click', () => {
  regPending = null;
  $('reg-error').textContent = '';
  showRegStep(false);
  $('reg-email').focus();
});
$('reset-resend').addEventListener('click', async () => {
  if (!resetEmail) return;
  const error = $('reset-error');
  error.textContent = '';
  try {
    const data = await api('/api/password/forgot', { method: 'POST', body: { email: resetEmail } });
    if (data.ok) { startCooldown('reset-resend', 60); $('reset-otp').focus(); }
    else if (data.retryAfter) startCooldown('reset-resend', data.retryAfter);
    else error.textContent = authErrors[data.error] || authErrors.server_error;
  } catch { error.textContent = authErrors.server_error; }
});
$('reset-back').addEventListener('click', () => {
  resetEmail = null;
  $('reset-error').textContent = '';
  showResetStep(false);
  $('reset-email').focus();
});
$('forgot-link').addEventListener('click', () => {
  if (!$('reset-email').value) $('reset-email').value = $('login-email').value.trim();
});
for (const id of ['reg-otp', 'reset-otp']) {
  $(id).addEventListener('input', e => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
}
for (const button of document.querySelectorAll('.logout')) {
  button.addEventListener('click', () => {
    if (localStorage.getItem(tokenKey)) api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
    nextAfterLogin = null;
    endSession('#/');
  });
}

const statusLabels = { live: 'Открыт', closed: 'Закрыт', warming: 'Загрузка', offline: 'Нет связи' };
const expiries = new Map([[30, '30 сек'], [60, '1 мин'], [120, '2 мин'], [300, '5 мин']]);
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
  $('availability').textContent = feed === 'offline' ? 'Котировки недоступны' : live.length ? 'Доступно валютных пар' : 'Нет открытых пар';
  $('feedState').dataset.state = feed;
  $('feedState').lastElementChild.textContent = feed === 'offline' ? 'Нет связи' : '';
  document.dispatchEvent(new Event('terminal-market'));
}

let marketFilter = (() => { try { return localStorage.getItem('044_market_filter') || 'all'; } catch { return 'all'; } })();
if (!['all', 'otc', 'regular'].includes(marketFilter)) marketFilter = 'all';

function setMarketFilter(value) {
  marketFilter = value;
  try { localStorage.setItem('044_market_filter', value); } catch {}
  renderPairLists();
}
for (const button of document.querySelectorAll('[data-market]')) {
  button.addEventListener('click', () => setMarketFilter(button.dataset.market));
}

function renderPairLists() {
  const search = $('pairSearch').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const saved=favorites();
  const focusedPair = document.activeElement?.dataset.pair;
  for (const button of document.querySelectorAll('[data-market]')) {
    button.setAttribute('aria-pressed', String(button.dataset.market === marketFilter));
  }
  const live = otc => pairs.filter(pair => pair.otc === otc && pair.status === 'live').length;
  $('cntOtc').textContent = pairs.length ? live(true) : '';
  $('cntRegular').textContent = pairs.length ? live(false) : '';
  $('secOtc').hidden = marketFilter === 'regular';
  $('secRegular').hidden = marketFilter === 'otc';
  for (const [id, otc] of [['sxPairsMarket', false], ['sxPairsOtc', true]]) {
    if ((otc && marketFilter === 'regular') || (!otc && marketFilter === 'otc')) continue;
    const matches = pairs.filter(pair => pair.otc === otc && (!starredOnly || saved.has(pair.id)) && pair.id.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(search));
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
      const star=document.createElement('button');
      star.className='star-pair';
      star.textContent=saved.has(pair.id)?'★':'☆';
      star.setAttribute('aria-label','Избранное · '+pair.id);
      star.setAttribute('aria-pressed',String(saved.has(pair.id)));
      star.onclick=()=>{
        if(saved.has(pair.id))saved.delete(pair.id);else saved.add(pair.id);
        localStorage.setItem(starKey(),JSON.stringify([...saved]));
        $('starCount').textContent=saved.size;
        renderPairLists();
      };
      const entry=document.createElement('div');
      entry.className='pair-entry';
      entry.append(button,star);
      return entry;
    });
    const message = feed === 'loading' ? 'Загрузка пар…' : feed === 'offline' ? 'Нет связи с сервером.' : starredOnly ? 'Нет избранных пар в этом разделе.' : search ? 'Совпадений нет.' : 'Нет доступных инструментов.';
    list.replaceChildren(...(buttons.length ? buttons : [emptyText(message, 'pair-empty')]));
    Array.from(list.querySelectorAll('.sx-pair')).find(button => button.dataset.pair === focusedPair && !button.disabled)?.focus({ preventScroll: true });
  }
}

$('pairSearch').addEventListener('input', renderPairLists);

function selectPair(pair, fromList = true) {
  if (selectedPair !== pair) clearSignal();
  selectedPair = pair;
  renderPairLists();
  renderSignalControls();
  if (fromList && $('pairSheet').open) {
    $('pairSheet').close();
    ($('sxTf').querySelector('[aria-pressed="true"]') || $('sxTf').firstElementChild)?.focus({ preventScroll: true });
  }
}

function renderSignalControls() {
  $('selectedPair').textContent = selectedPair || 'Выбрать пару';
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

  marketRequest = (async () => {
    try {
      const token = localStorage.getItem(tokenKey);
      const response = await fetch(apiBase + '/api/signals', { cache:'no-store', headers: token ? { Authorization: 'Bearer ' + token } : {}, signal: AbortSignal.timeout(10000) });
      if (!response.ok) throw new Error('market_unavailable');
      const { signals } = await response.json();
      if (!signals || typeof signals !== 'object' || Array.isArray(signals)) throw new Error('market_unavailable');
      pairs = Object.entries(signals).map(([id, raw]) => {
        const pct = raw?.payout;
        const payout = Number.isInteger(pct) && pct > 0 && pct <= 100 ? pct : null;
        return { id, otc: id.includes('OTC'), status: marketStatus(raw), payout, payoutAgeSec:raw.payoutAgeSec };
      });
      pairs.sort((a, b) => Number(b.status === 'live') - Number(a.status === 'live') || a.id.localeCompare(b.id));
      feed = 'ready';
    } catch {
      pairs = [];
      feed = 'offline';
    } finally {
      if (selectedPair && !pairs.some(pair => pair.id === selectedPair && pair.status === 'live')) {
        selectedPair = null;
        clearSignal();
      }
      renderMarket();
      renderPairLists();
      renderSignalControls();

      marketRequest = null;
    }
  })();
  return marketRequest;
}

setInterval(() => {
  if (!document.hidden && (activeView === 'home' || activeView === 'signals')) refreshMarket();
}, 15000);

function clearSignal() {
  colorBear($('signalBear'),0);
  clearInterval(signalTimer);
  $('sxResult').dataset.empty = 'true';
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
  title.textContent = { long: 'ВВЕРХ', short: 'ВНИЗ', neutral: 'Ждите' }[direction];
  const subject = document.createElement('small');
  subject.textContent = pair;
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

async function requestSignal(pair,expiry) {
  const started=Date.now();
  const data=await api('/api/signal?'+new URLSearchParams({pair,expiry}),{privateRoute:true});
  if(!data.available)return data;
  if(data.pair!==pair || data.expiry!==expiry || !['short','long'].includes(data.direction)
      || !Number.isFinite(data.pct) || !Number.isFinite(data.price))return {available:false};
  // Use browser time at dispatch as a conservative bound, even with device clock skew.
  return {...data,receivedAt:started};
}

function renderSignal(signal) {
  document.dispatchEvent(new CustomEvent('terminal-signal',{detail:signal}));
  const { pair, expiry, pct, ema9, ema21, price, rsi, support, resistance, candleSec } = signal;
  const weak = pct < 65;
  const mascot=$('signalBear');
  colorBear(mascot,weak?0:signal.direction==='long'?1:2);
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
  {
    const subject=card.querySelector('.reading-title small');
    const duration=document.createElement('span');
    duration.textContent=timeLabel(expiry);
    duration.setAttribute('aria-label','Время сделки '+timeLabel(expiry));
    subject.replaceChildren(pair,duration);
  }
  const time = clock.format(new Date(signal.generatedAt || Date.now()));
  const stamp = emptyText('Получен в ' + time, 'sx-valid');
  const info = document.createElement('details');
  const label = document.createElement('summary');
  label.textContent = 'Показатели сигнала';
  info.append(label,card.querySelector('.reading-details'),card.querySelector('.reading-note'));
  card.append(stamp,info);
  $('sxResult').replaceChildren(card);
  clearInterval(signalTimer);
  if (weak) return;

  const deadline = signal.receivedAt + Math.min(30, Math.max(5, Math.round(expiry / 3))) * 1000;
  stamp.setAttribute('aria-live', 'off');
  function updateCountdown() {
    const left = Math.ceil((deadline - Date.now()) / 1000);
    if (left > 0) {
      stamp.textContent = 'Актуален ещё ' + left + ' сек';
      stamp.title = 'Получен в ' + time;
      return;
    }
    clearInterval(signalTimer);
    card.classList.add('stale');
    colorBear(mascot,0);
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
  document.querySelector('.signal-stage').scrollIntoView({block:'nearest'});
  clearInterval(signalTimer);
  $('sxResult').dataset.empty = 'false';
  colorBear($('signalBear'),0);
  $('sxResult').replaceChildren(emptyText('Анализируем котировки…'));
  renderSignalControls();
  try {
    const signal = await requestSignal(pair,expiry);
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

  }
});

const fileTypes = new Set(['image/png', 'image/jpeg', 'image/webp']);
// The AI endpoint caps the encoded image at 10 MiB.
const maxImageBytes = 7.5 * 1024 * 1024;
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
  $('chatAnalysisSend').hidden = !attachment;
  $('chatAnalysisSend').disabled = !attachment || analyzing;
  $('chatAnalysisSend').textContent = analyzing ? 'Анализируем…' : 'Разобрать';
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
    error.textContent = 'Изображение слишком большое. Максимальный размер — 7,5 МБ.';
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
    if (!contents.classList.contains('analysis-answer')) colorBear(avatar,0);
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
    colorBear(avatar,contents.dataset.tone==='long'?1:contents.dataset.tone==='short'?2:0,first?840:0);
    if (first && !document.body.classList.contains('still') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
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
  const signal = tone === 'neutral' ? 'Нет чёткого сигнала' : up ? 'ВВЕРХ' : 'ВНИЗ';
  const ind = analysis.indicators || {};
  const prose = [analysis.reasoning].filter(Boolean);
  if (Array.isArray(ind)) prose.push(...ind);
  else {
    if (ind.rsi != null && !/RSI/i.test(prose.join(' '))) prose.push(/RSI/i.test(ind.rsi) ? ind.rsi : 'RSI — ' + ind.rsi);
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
      const error = { ai_not_configured: 'AI-анализ сейчас недоступен.', image_too_large: 'Сервер отклонил размер изображения.', quota_exceeded: 'Дневной лимит AI-анализов исчерпан. Попробуйте завтра.', rate_limited: 'Слишком часто. Подождите минуту.', ai_busy: 'AI-анализ временно перегружен. Попробуйте позже.', unsupported_image: 'Поддерживаются PNG, JPG, WEBP и GIF.' }[data.error];
      addAnalysisMessage('ai', emptyText(error || 'Не удалось проанализировать график. Попробуйте ещё раз.', 'reading-note'));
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

const colorBear = StudioBear.mount;
const motionSwitch=document.querySelector('#member .toggle');
function setMotion(on){
  document.body.classList.toggle('still',!on);
  motionSwitch.setAttribute('aria-checked',String(on));
}
setMotion(localStorage.getItem('044_animation')!=='off');
motionSwitch.onclick=()=>{
  setMotion(document.body.classList.contains('still'));
  localStorage.setItem('044_animation',document.body.classList.contains('still')?'off':'on');
};
const playCard=(()=>{
const card=document.querySelector('.card'),grain=document.createElement('canvas');
grain.width=1500;grain.height=850;card.prepend(grain);
const ctx=grain.getContext('2d'),img=ctx.createImageData(1500,850);let seed=173;
function rand(){seed=seed*16807%2147483647;return seed/2147483647-.5}
for(let y=0;y<850;y++){
let line=rand()*50,t=0;
for(let x=0;x<1500;x++){
t=.94*t+rand()*39;
let v=127+line+t+rand()*55,i=(y*1500+x)*4;
img.data[i]=img.data[i+1]=img.data[i+2]=v;img.data[i+3]=255;
}}
ctx.putImageData(img,0,0);
const reduce=matchMedia('(prefers-reduced-motion:reduce)');
let px=0,py=0,drag=false,prev=0;
function draw(x,y,p){
card.style.setProperty('--x',x+'deg');card.style.setProperty('--y',y+'deg');
card.style.setProperty('--p',p+'%');
card.style.setProperty('--light',document.body.classList.contains('still')?1.55:1.48+.65*Math.exp(-Math.pow((p-69)/18,2)));
}
const seek=t=>{let s=t*Math.PI*2;draw(-4.3*Math.sin(s),2.1*Math.sin(s*2),50-87*Math.cos(s))};
function move(e){
if(reduce.matches)return;
const r=card.getBoundingClientRect();drag=true;
px=Math.max(-1,Math.min(1,2*(e.clientX-r.left)/r.width-1));py=2*(e.clientY-r.top)/r.height-1;
draw(px*8,-py*5,50+px*62);
}
card.onpointermove=card.onpointerdown=move;
card.onpointercancel=card.onpointerleave=()=>{drag=false;prev=performance.now()};
card.onpointerup=e=>{if(e.pointerType!=='mouse')card.onpointerleave()};
function loop(now){if ($('profileView').hidden || document.hidden) { active=false; return; }if(!drag){if(reduce.matches || document.body.classList.contains("still"))draw(0,0,24);else if(prev&&now-prev<650){
let a=(1-Math.cos(Math.PI*(now-prev)/650))/2;draw(px*8*(1-a),-py*5*(1-a),(50+px*62)*(1-a)-37*a);
}else seek(((now-prev-(prev?650:0))%7400)/7400)}
requestAnimationFrame(loop)}

let active=false;
return ()=>{ if(!active){ active=true;requestAnimationFrame(loop); } };
})();
document.addEventListener('visibilitychange',()=>{if(activeView==='profile') playCard()});
$('askExit').onclick=()=>$('exitDialog').showModal();
$('exitDialog').querySelector('.logout').addEventListener('click',()=>$('exitDialog').close());
const copyId=document.querySelector('#member .copy');
copyId.onclick=async()=>{
  try{
    await navigator.clipboard.writeText($('userNumber').textContent);
    copyId.firstElementChild.textContent='СКОПИРОВАНО';
    setTimeout(()=>copyId.firstElementChild.textContent='ID АККАУНТА',1500);
  }catch{window.prompt('ID аккаунта',$('userNumber').textContent)}
};
const mobilePairs = matchMedia('(max-width: 860px)');
const pairPanel = $('pairPanel');
const pairSheet = $('pairSheet');
const signalGrid = document.querySelector('.signal-grid');
function placePairs() {
  pairSheet.close();
  (mobilePairs.matches ? pairSheet : signalGrid).prepend(pairPanel);
}
function openPairs() {
  if (mobilePairs.matches) {
    pairSheet.showModal();
    $('closePairs').focus({ preventScroll:true });
  } else $('pairSearch').focus();
}
mobilePairs.addEventListener('change', placePairs);
placePairs();
$('openPairs').onclick = openPairs;
$('closePairs').onclick = () => pairSheet.close();
pairSheet.onclick = event => {
  if (event.target === pairSheet) pairSheet.close();
};
renderAttachment();
let starredOnly=false;
function starKey(){return '044_favorites_'+localStorage.getItem(userKey)}
function favorites(){try{return new Set(JSON.parse(localStorage.getItem(starKey())||'[]'))}catch{return new Set()}}
function showStars(value){
  starredOnly=value;
  $('filterStars').setAttribute('aria-pressed',String(value));
  $('filterStars').textContent=value?'★ Избранное · Показать все':'☆ Избранное';
  $('pairSearch').value='';
  renderPairLists();
}
$('filterStars').onclick=()=>showStars(!starredOnly);
document.querySelectorAll('.favorites-link').forEach(el=>el.onclick=()=>showStars(true));
document.querySelectorAll('a[href="#/signals"]:not(.favorites-link)').forEach(el=>el.addEventListener('click',()=>showStars(false)));
renderPairLists();
renderSignalControls();
function changeRoute() {
  const isPublic = hash => ['', '#/', ...authRoutes].includes(hash);
  if (!document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches ||
      !isPublic(lastRoute) || !isPublic(location.hash)) {
    renderRoute();
    return;
  }
  document.startViewTransition(() => {
    document.documentElement.classList.add('has-navigated');
    renderRoute();
  });
}

window.addEventListener('storage',e=>{
  if(e.key===tokenKey || e.key===null)location.reload();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('authView').hidden) location.hash = '#/';
});
async function restoreSession(){
  const token=localStorage.getItem(tokenKey);
  if(token){
    try {
      const user=await api('/api/me',{privateRoute:true});
      if(!user.userId||!user.email)throw Error('session_unavailable');
      if(token!==localStorage.getItem(tokenKey))return;
      identify(user.userId,user.email);
      if(!location.hash||['#/', ...authRoutes].includes(location.hash))location.replace('#/terminal');
    }catch(error){
      if(error.message!=='session_expired'){
        nextAfterLogin=location.hash;
        location.replace('#/login');
        $('login-error').textContent='Не удалось проверить сессию. Обновите страницу или войдите снова.';
      }
    }
  }
  window.addEventListener('hashchange',changeRoute);
  renderRoute();
}
restoreSession();
