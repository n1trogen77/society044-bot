'use strict';
(() => {
  const view = $('scannerView');
  const action = $('scanAction');
  const status = $('scanStatus');
  let expiry = 30, market = 'all', threshold = 85;
  let revision = 0, pending, nextScan, timer;
  let started, pausedAt;
  const isSearching = () => view.dataset.phase === 'searching';
  const visible = () => activeView === 'scanner' && !document.hidden && Boolean(sessionUser);

  // The dial spans 270 degrees. One division is one indicator point.
  for (let i = 0; i <= 100; i++) {
    const mark = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    mark.setAttribute('d', 'M160 20v' + (i % 10 === 0 ? 13 : i % 5 === 0 ? 9 : 5));
    mark.setAttribute('transform', 'rotate(' + (i * 2.7 - 135) + ' 160 160)');
    $('scanTicks').append(mark);
  }
  function dial(label, value) {
    $('scanMetric').textContent = label;
    $('scanValue').textContent = value ?? '—';
    $('scanArc').setAttribute('stroke-dasharray', (value ?? 0) * 3 + ' 400');
  }
  function phase(name) {
    view.dataset.phase = name;
    $('scanSettings').hidden = name !== 'idle';
    $('scanProgress').hidden = name !== 'searching';
    $('scanResult').hidden = $('scanEdit').hidden = name !== 'found' && name !== 'expired';
    action.textContent = name === 'idle' ? 'Начать поиск' : name === 'searching' ? 'Остановить поиск' : 'Искать снова';
  }
  function settings() {
    for (const [id, value] of [['scanMarkets',market], ['scanTimes',expiry]]) {
      for (const button of $(id).children) button.setAttribute('aria-pressed',String(button.value === String(value)));
    }
    $('scanMin').textContent = threshold;
    $('scanMinus').disabled = threshold <= 65;
    $('scanPlus').disabled = threshold >= 90;
    dial('Порог сигнала',threshold);
  }
  for (const [seconds, label] of expiries) {
    const button = document.createElement('button');
    button.type = 'button';
    button.value = seconds;
    button.textContent = label;
    button.onclick = () => { expiry = seconds; settings(); };
    $('scanTimes').append(button);
  }
  for (const button of $('scanMarkets').children) {
    button.onclick = () => { market = button.value; settings(); };
  }
  $('scanMinus').onclick = () => { threshold--; settings(); };
  $('scanPlus').onclick = () => { threshold++; settings(); };

  function cancel() {
    revision++;
    clearTimeout(nextScan);
    clearInterval(timer);
    pending?.abort();
    pending = null;
  }
  function idle(message = 'Найдите пару с нужной силой сигнала.') {
    cancel();
    phase('idle');
    $('scanTitle').textContent = 'Сканер';
    status.textContent = message;
    delete view.dataset.direction;
    settings();
  }
  function result(signal, sentAt) {
    cancel();
    phase('found');
    const up = signal.direction === 'long';
    view.dataset.direction = signal.direction;
    dial('Сила сигнала',signal.score);
    $('scanTitle').textContent = 'Сигнал найден';
    $('scanPair').textContent = signal.pair;
    $('scanDirection').querySelector('span').textContent = up ? 'Вверх' : 'Вниз';
    $('scanTerm').textContent = timeLabel(signal.expiry);
    $('scanPay').textContent = signal.payout ? signal.payout + '%' : '—';
    $('scanStamp').textContent = clock.format(new Date());
    const limit = Math.min(30, Math.max(5, Math.round(expiry/3)));
    const deadline = sentAt + limit*1000 - signal.quoteAgeMs;
    const countdown = () => {
      const remaining = Math.ceil((deadline - Date.now())/1000);
      if (remaining <= 0) {
        clearInterval(timer);
        phase('expired');
        $('scanTitle').textContent = 'Сигнал устарел';
        status.textContent = 'Запустите поиск для новой проверки.';
      } else {
        const label = 'До устаревания сигнала · ' + remaining + ' сек';
        if (status.textContent !== label) status.textContent = label;
      }
    };
    timer = setInterval(countdown, 250);
    countdown();
    document.dispatchEvent(new CustomEvent('terminal-signal', {detail:{
      ...signal, pct:signal.score, receivedAt:sentAt
    }}));
  }

  function waiting(message) {
    if (status.textContent !== message) status.textContent = message;
    $('scanCount').textContent = '—';
    dial('Лучший балл',null);
  }
  async function poll() {
    if (!isSearching() || !visible()) return;
    const run = revision;
    const controller = new AbortController();
    pending = controller;
    const timeout = setTimeout(() => controller.abort(), 6500);
    const sentAt = Date.now();
    let delay = 1800;
    try {
      const params = new URLSearchParams({market,expiry,threshold});
      const data = await api('/api/scanner?' + params, {privateRoute:true,signal:controller.signal});
      if (run !== revision || !visible()) return;
      if (data.error === 'rate_limited') {
        delay = Math.max(3, data.retryAfter || 5)*1000;
        waiting('Лимит запросов. Продолжим автоматически.');
      } else if (data.error === 'session_unavailable' || data.error === 'server_error') {
        delay = 4000;
        waiting('Сервис временно недоступен. Повторим поиск через 4 секунды.');
      } else if (data.error) {
        idle('Параметры недоступны. Обновите страницу.');
        return;
      } else if (data.market !== market || data.expiry !== expiry || data.threshold !== threshold) {
        throw new Error('inconsistent scan');
      } else if (data.status === 'offline') {
        waiting('Ждём подключения к котировкам…');
        delay = 4000;
      } else if (!data.checked) {
        waiting('Ждём открытых пар со свежими котировками…');
        $('scanCount').textContent = '0';
        delay = 3000;
      } else {
        const match = data.match;
        if (match) {
          if (match.expiry !== expiry || match.score !== data.best || !Number.isInteger(match.score) ||
              match.score < threshold || match.score > 100 || !['long','short'].includes(match.direction) ||
              !match.pair || !(match.quoteAgeMs >= 0 && match.quoteAgeMs <= 2000)) throw new Error('invalid match');
          if (Date.now() - sentAt + match.quoteAgeMs < 4000) {
            result(match, sentAt);
            return;
          }
          waiting('Обновляем котировки…');
        } else {
          $('scanCount').textContent = data.checked;
          dial('Лучший балл', data.best);
          const message = {all:'Проверяем все открытые пары',otc:'Проверяем пары OTC',regular:'Проверяем обычный рынок'}[market];
          if (status.textContent !== message) status.textContent = message;
        }
      }
    } catch {
      if (run !== revision) return;
      waiting('Связь прервалась. Повторяем поиск…');
      delay = 4000;
    } finally {
      clearTimeout(timeout);
      if (run === revision) pending = null;
    }
    if (run === revision && visible() && isSearching()) nextScan = setTimeout(poll, delay);
  }
  function trackTime() {
    const s = Math.floor((Date.now() - started)/1000);
    $('scanElapsed').textContent = [Math.floor(s/60),s%60].map(n => String(n).padStart(2,'0')).join(':');
  }
  function start() {
    cancel();
    delete view.dataset.direction;
    phase('searching');
    $('scanTitle').textContent = 'Идёт поиск';
    $('scanTarget').textContent = threshold + ' из 100';
    $('scanDuration').textContent = timeLabel(expiry);
    started = Date.now();
    pausedAt = null;
    trackTime();
    timer = setInterval(trackTime, 1000);
    waiting('Проверяем котировки…');
    poll();
  }
  action.onclick = () => isSearching() ? idle('Поиск остановлен.') : start();
  $('scanEdit').onclick = () => { idle(); action.focus({preventScroll:true}); };
  document.addEventListener('visibilitychange', () => {
    if (view.dataset.phase === 'found' && document.hidden) { idle(); return; }
    if (!isSearching()) return;
    if (document.hidden) {
      cancel();
      pausedAt = Date.now();
      waiting('Поиск на паузе');
    } else if (visible() && pausedAt != null) {
      started += Date.now() - pausedAt;
      pausedAt = null;
      timer = setInterval(trackTime, 1000);
      poll();
    }
  });
  document.addEventListener('terminal-session', () => {
    expiry = 30; market = 'all'; threshold = 85;
    idle();
  });
  window.addEventListener('hashchange', () => { if (location.hash !== '#/scanner') idle(); });
  window.addEventListener('pagehide', () => idle());
  settings();
})();
