'use strict';
// Static review host only. No database, credentials, bot, quotes or trading APIs.
const express = require('express');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..', 'public');
const page = fs
  .readFileSync(path.join(root, 'index.html'), 'utf8')
  .replace(/<form class="auth-form"[^>]*>[\s\S]*?<\/form>/g, (form) =>
    form
      .replace(/<input /g, '<input disabled ')
      .replace(/<button /g, '<button disabled ')
      .replace('</h1>', '</h1><p role="note">Тестовая версия. Ввод данных отключён.</p>'),
  );
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data: blob:; connect-src 'none'; form-action 'none'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'",
  });
  next();
});
app.get(['/', '/index.html'], (req, res) => res.set('Cache-Control', 'no-store').type('html').send(page));
app.get(
  /\.(css|js|woff2|webp|ico|png|txt)$/i,
  express.static(root, { index: false, redirect: false, extensions: false, maxAge: '0s' }),
);
app.use((req, res) => res.status(404).end());
app.listen(process.env.PORT || 3017, '0.0.0.0', () => console.log('SOCIETY 044 homepage preview ready'));
