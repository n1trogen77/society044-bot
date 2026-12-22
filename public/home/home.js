(() => {
  'use strict';
  const root = document.getElementById('landing');
  const $ = (s) => root.querySelector(s),
    $$ = (s) => root.querySelectorAll(s);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const motionEnabled = () => !reduced.matches && !document.body.classList.contains('still');
  $('#knot').innerHTML = Array.from(
    { length: 12 },
    (_, k) => `<ellipse cx="32" cy="32" rx="27.5" ry="12.3" transform="rotate(${15 * k} 32 32)"/>`,
  ).join('');
  $('#guilloche').innerHTML = Array.from({ length: 92 }, (_, i) => {
    const t = i / 91;
    return `<path d="M${114 + 533 * t} -55 C${600 + 300 * t} ${212 - 360 * t} ${290 - 266 * t} ${198 + 127 * t} ${690 - 394 * t} 448"/>`;
  }).join('');
  // Binance BTC/USDT, 5 March 2024. Five-minute candles [open, high, low, close, volume].
  const data = [
    [66781.82, 66855.02, 66639.14, 66708.71, 162.67],
    [66708.72, 66719.55, 66603.16, 66682.43, 158.78],
    [66682.44, 66771.0, 66642.82, 66726.44, 134.09],
    [66726.43, 66850.29, 66697.19, 66821.1, 131.46],
    [66821.1, 66833.25, 66558.55, 66621.22, 212.86],
    [66621.22, 66700.02, 66550.0, 66676.24, 271.22],
    [66676.25, 66681.1, 66520.82, 66521.92, 265.19],
    [66521.92, 66709.7, 66490.0, 66673.33, 324.79],
    [66673.33, 66714.61, 66612.53, 66702.45, 189.89],
    [66702.45, 66711.45, 66632.85, 66656.31, 129.98],
    [66656.32, 66748.25, 66581.81, 66743.67, 165.58],
    [66743.67, 66859.58, 66735.59, 66835.7, 180.68],
    [66835.7, 67029.71, 66829.91, 67029.7, 229.86],
    [67029.71, 67100.0, 66917.32, 67000.07, 289.29],
    [67000.07, 67041.1, 66841.11, 66907.47, 162.48],
    [66907.47, 66975.0, 66874.43, 66928.23, 150.3],
    [66928.23, 67048.69, 66850.72, 67048.15, 180.98],
    [67048.16, 67198.54, 67041.41, 67179.6, 202.17],
    [67179.61, 67198.54, 67061.89, 67121.09, 230.75],
    [67121.1, 67200.0, 67021.25, 67171.1, 193.28],
    [67171.09, 67261.1, 67153.49, 67242.54, 185.1],
    [67242.54, 67326.52, 67240.0, 67325.03, 303.05],
    [67325.03, 67592.28, 67312.38, 67471.1, 405.47],
    [67471.11, 67696.99, 67421.45, 67661.58, 322.07],
    [67661.58, 67846.0, 67575.56, 67832.03, 363.78],
    [67832.02, 68025.94, 67768.32, 67916.5, 591.35],
    [67916.5, 67999.0, 67841.1, 67887.94, 298.82],
    [67887.93, 67910.0, 67641.1, 67649.82, 286.01],
    [67649.82, 67726.89, 67504.19, 67610.3, 287.64],
    [67610.31, 67850.0, 67610.3, 67823.23, 275.98],
    [67823.22, 67880.15, 67726.06, 67821.11, 185.77],
    [67821.11, 67860.78, 67745.04, 67754.94, 161.04],
    [67754.94, 67758.18, 67551.24, 67658.04, 176.34],
    [67658.05, 67823.43, 67611.1, 67770.01, 199.78],
    [67770.02, 67796.25, 67500.0, 67641.07, 302.35],
    [67641.07, 67675.17, 67500.0, 67568.34, 151.17],
    [67568.34, 67598.19, 67388.0, 67506.28, 305.26],
    [67506.28, 67677.64, 67500.0, 67620.04, 261.52],
    [67620.03, 67628.85, 67261.1, 67282.27, 337.17],
    [67282.27, 67590.0, 67244.0, 67576.02, 229.64],
    [67576.02, 67661.5, 67404.57, 67411.58, 262.59],
    [67411.58, 67780.0, 67274.77, 67740.0, 415.56],
    [67740.0, 68389.0, 67701.11, 68360.96, 770.49],
    [68360.96, 68600.0, 68223.4, 68519.88, 1140.97],
    [68519.87, 68737.66, 68446.42, 68731.0, 660.9],
    [68731.0, 68789.0, 68433.42, 68710.41, 820.03],
    [68710.41, 69000.0, 68194.43, 68549.95, 1421.23],
    [68543.09, 68554.99, 67100.0, 67862.7, 1869.69],
  ];
  function drawChart() {
    const mobile = matchMedia('(max-width:760px)').matches,
      w = mobile ? 530 : 740,
      h = mobile ? 320 : 366,
      n = mobile ? 31 : 41,
      d = data.slice(-n),
      step = (w - 163) / (n - 1),
      x = (i) => 14 + step * i,
      y = (val) => 50 + (69000 - val) * ((h - 121) / (mobile ? 2000 : 2500));
    let s =
      '<svg viewBox="0 0 ' +
      w +
      ' ' +
      h +
      '" role="img" aria-label="График исторических цен BTC/USDT"><defs><linearGradient id="height" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#fff"/><stop offset="1" stop-color="#818184"/></linearGradient></defs>';
    const path = (a, color, more = '') => '<path d="' + a + '" stroke="' + color + '" ' + more + '/>',
      txt = (a, b, t, fill = '#909094', anchor = 'middle') =>
        '<text x="' + a + '" y="' + b + '" fill="' + fill + '" text-anchor="' + anchor + '">' + t + '</text>';
    for (let i = 0; i < (mobile ? 5 : 6); i++) {
      let yy = y(69000 - 500 * i);
      s +=
        path('M0 ' + yy + 'H' + (w - 68), '#242426') +
        (Math.abs(yy - y(67862.7)) > 24
          ? txt(w - 1, yy + 4, (69000 - 500 * i).toLocaleString('ru-RU'), '#89898f', 'end')
          : '');
    }
    d.forEach(([o, hi, lo, cl, vol], i) => {
      let min = 910 - 5 * (n - i),
        a = x(i),
        b = cl > o ? '#eeeef1' : '#646468';
      if (min % 30 === 0) {
        s +=
          path('M' + a + ' 4V' + (h - 34), '#1e1e20') +
          txt(a, h - 9, Math.floor(min / 60) + ':' + String(min % 60).padStart(2, '0'));
      }
      s += path('M' + a + ' ' + y(hi) + 'V' + y(lo), b, 'stroke-width="1.25"');
      let ht = Math.max(2, Math.abs(y(o) - y(cl)));
      s +=
        '<rect x="' +
        (a - step * 0.287) +
        '" y="' +
        Math.min(y(o), y(cl)) +
        '" width="' +
        step * 0.574 +
        '" height="' +
        ht +
        '" fill="' +
        b +
        '" rx="1"/>';
      let v = Math.min(30, vol / 56);
      s +=
        '<rect x="' +
        (a - step * 0.25) +
        '" y="' +
        (h - 33 - v) +
        '" width="' +
        step * 0.5 +
        '" height="' +
        v +
        '" fill="' +
        b +
        '" opacity=".22" rx=".7"/>';
    });
    let px = x(n - 2),
      py = y(69000);
    s +=
      path('M15 ' + py + 'H' + (w - 69), '#aaa', 'stroke-dasharray="4 5"') +
      path('M' + px + ' ' + (py - 19) + 'v19', '#aaa');
    s +=
      '<circle cx="' +
      px +
      '" cy="' +
      py +
      '" r="13" fill="#ffffff1a"/><circle cx="' +
      px +
      '" cy="' +
      py +
      '" r="4" fill="white"/>' +
      txt(px - 2, py - 29, '69 000 $', 'white');
    let close = y(67862.7);
    s +=
      path('M' + x(n - 1) + ' ' + close + 'H' + (w - 65), '#aaa', 'stroke-dasharray="3 4"') +
      '<rect x="' +
      (w - 66) +
      '" y="' +
      (close - 13) +
      '" width="70" height="26" fill="#dedee0" rx="7"/>' +
      txt(w - 31, close + 5, '67 863', '#090909');
    $('#chart').innerHTML = s + '</svg>';
  }
  drawChart();
  matchMedia('(max-width:760px)').addEventListener('change', drawChart);
  const panels = [
    [
      'neural',
      'AI-анализ',
      'Отбой от 69 000 $',
      'Цена коснулась уровня и вернулась под него. Следующая пятиминутная свеча закрылась ниже.',
      'До движения',
      '68 550 $',
      'Через 5 минут',
      '67 863 $',
    ],
    [
      'wave',
      'Сигналы',
      'Снижение',
      'Пример сигнала на историческом графике. После касания уровня 69 000 $ цена развернулась.',
      'Инструмент',
      'BTC/USDT',
      'Время сделки',
      '5 мин',
    ],
    [
      'ratio',
      'Калькулятор',
      'Размер позиции',
      'Пример расчёта для баланса 1 000 $ и доли 1 %. При потере всей ставки убыток составит 10 $.',
      'Баланс',
      '1 000 $',
      'Размер позиции',
      '10 $',
    ],
  ];
  let idx = 0;
  function choose(i) {
    const animate = i !== idx && motionEnabled();
    idx = i;
    const [icon, name, h, p, a, b, k, l] = panels[i];
    $('.side').innerHTML =
      '<div class="aihead"><svg viewBox="0 0 64 64"><use href="#' +
      icon +
      '"/></svg>' +
      name +
      '</div><h3>' +
      h +
      '</h3><p>' +
      p +
      '</p><div class="quote"><div class="metric">' +
      a +
      '<b>' +
      b +
      '</b></div><div class="metric">' +
      k +
      '<b>' +
      l +
      '</b></div></div>';
    if (animate)
      $('.side').animate(
        [
          { opacity: 0, transform: 'translateY(7px)' },
          { opacity: 1, transform: 'none' },
        ],
        { duration: 380, easing: 'ease-out' },
      );
    $$('.tabs button').forEach((el, j) => {
      el.classList.toggle('active', i === j);
      el.setAttribute('aria-pressed', j === i);
    });
  }
  choose(0);
  $$('[data-choice]').forEach((el) => (el.onclick = () => choose(+el.dataset.choice)));
  $('#next').onclick = () => choose((idx + 1) % 3);
  const nav = $('nav'),
    toggle = $('.burger');
  function setMenu(open) {
    nav.classList.toggle('shown', open);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.setAttribute('aria-label', open ? 'Закрыть меню' : 'Меню');
  }
  toggle.addEventListener('click', () => setMenu(!nav.classList.contains('shown')));
  document.addEventListener('click', (e) => {
    if (!toggle.contains(e.target)) setMenu(false);
  });
  document.addEventListener('focusin', (e) => {
    if (!e.target.closest('#landing header')) setMenu(false);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && nav.classList.contains('shown')) {
      setMenu(false);
      toggle.focus();
    }
  });
  matchMedia('(max-width:760px)').addEventListener('change', () => setMenu(false));

  // Enhance visible elements only. No hidden content when scripting or motion is disabled.
  if ('IntersectionObserver' in window) {
    const reveal = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          reveal.unobserve(el);
          if (!motionEnabled() || el.matches(':focus-within') || entry.boundingClientRect.top < -8) continue;
          const stagger = el.matches('.module,details') ? [...el.parentElement.children].indexOf(el) * 70 : 0;
          const first = el.closest('.copy');
          el.animate(
            [
              { opacity: 0, transform: 'translate3d(0,' + (first ? 12 : 22) + 'px,0)' },
              { opacity: 1, transform: 'translate3d(0,0,0)' },
            ],
            {
              duration: first ? 690 : 820,
              easing: 'cubic-bezier(.16,.84,.27,1)',
              delay: first ? [...first.children].indexOf(el) * 68 : stagger,
              fill: 'backwards',
            },
          );
        }
      },
      { threshold: 0 },
    );
    $$('.copy > *, .module, .cap, .frame, .pass, .access article,.questions h2,details,footer .wrap').forEach(
      (el) => reveal.observe(el),
    );
  }
})();
