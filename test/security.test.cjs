'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixture.cjs');

test('security hardening', async t => {
  const f = await fixture();
  t.after(f.close);
  const rl = require('../lib/rate-limit');
  const ADMIN = process.env.ADMIN_KEY;

  const raw = (path, opts = {}) => fetch(f.url + path, opts);
  const api = async (path, token, body, headers = {}) => {
    const res = await raw('/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
      body: body && JSON.stringify(body),
    });
    let json = {};
    try { json = await res.json(); } catch {}
    return { status: res.status, headers: res.headers, ...json };
  };

  const password = 'correct-horse-9';
  const code1 = await f.approve('55500100', 61);
  const user = await api('register', null, { email: 'Trader@Example.test', password, inviteCode: code1 });
  assert.equal(user.ok, true);

  await t.test('security headers on pages and API, no framework fingerprint', async () => {
    for (const path of ['/', '/api/me']) {
      const res = await raw(path);
      assert.match(res.headers.get('content-security-policy'), /default-src 'self'.*frame-ancestors 'none'/);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('x-frame-options'), 'DENY');
      assert.equal(res.headers.get('x-powered-by'), null);
    }
    assert.equal((await raw('/api/me')).headers.get('cache-control'), 'no-store');
  });

  await t.test('CORS does not trust arbitrary origins', async () => {
    const res = await raw('/api/me', { headers: { Origin: 'https://evil.example' } });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal(res.headers.get('access-control-allow-credentials'), null);
  });

  await t.test('legacy auto-trading and debug endpoints are gone', async () => {
    for (const [method, path] of [
      ['POST', '/api/po/direct-login'], ['POST', '/api/po/start-login'], ['POST', '/api/po/submit-credentials'],
      ['POST', '/api/po/manual-ssid'], ['GET', '/api/po/debug'], ['POST', '/api/trade/open'],
      ['GET', '/api/trade/history'], ['GET', '/api/codes/validate/S044-AAAA-BBBB'], ['GET', '/api/nope'],
    ]) {
      const res = await raw(path, { method, headers: { Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 404, path);
      assert.deepEqual(await res.json(), { error: 'not_found' });
    }
    assert.doesNotMatch(await (await raw('/ws-test-page')).text(), /WS Test/);
  });

  await t.test('session tokens are stored hashed and legacy tokens are migrated', async () => {
    const { rows } = await f.sql.query('SELECT token FROM sessions');
    assert.ok(rows.length > 0);
    for (const r of rows) {
      assert.match(r.token, /^[0-9a-f]{64}$/);
      assert.notEqual(r.token, user.token);
    }
    const legacy = '3f2b8c1e-9a4d-4e6b-8f0a-1c2d3e4f5a6b';
    await f.sql.query("INSERT INTO sessions (user_id, token, expires_at) VALUES ($1, $2, NOW() + INTERVAL '1 hour')", [user.userId, legacy]);
    await f.sql.exec(f.schema); // runs the in-place migration, like a deploy restart
    assert.equal((await f.sql.query('SELECT 1 FROM sessions WHERE token = $1', [legacy])).rows.length, 0);
    assert.equal((await api('me', legacy)).email, 'trader@example.test');
  });

  await t.test('email is case-insensitive and normalized; password policy enforced', async () => {
    rl.reset();
    assert.equal((await api('login', null, { email: 'TRADER@example.TEST', password })).ok, true);
    const code2 = await f.approve('55500200', 62);
    assert.equal((await api('register', null, { email: 'trader@EXAMPLE.test', password, inviteCode: code2 })).error, 'email_taken');
    assert.equal((await api('register', null, { email: 'new@example.test', password: 'short7!', inviteCode: code2 })).error, 'password_too_short');
    assert.equal((await api('register', null, { email: 'not-an-email', password, inviteCode: code2 })).error, 'invalid_email');
    assert.equal((await api('register', null, { email: 'x@example.test', password: 'a'.repeat(129), inviteCode: code2 })).error, 'password_too_long');
  });

  await t.test('brute force: account locks after 8 failures, even for the right password', async () => {
    rl.reset();
    for (let i = 0; i < 8; i++) {
      assert.equal((await api('login', null, { email: 'trader@example.test', password: 'wrong-' + i })).status, 401);
    }
    const locked = await api('login', null, { email: 'trader@example.test', password });
    assert.equal(locked.status, 429);
    assert.equal(locked.error, 'rate_limited');
    assert.ok(Number(locked.headers.get('retry-after')) > 0);
    rl.reset();
    assert.equal((await api('login', null, { email: 'trader@example.test', password })).ok, true);
  });

  await t.test('registration attempts are throttled per IP', async () => {
    rl.reset();
    let last;
    for (let i = 0; i < 11; i++) last = await api('register', null, { email: `r${i}@example.test`, password, inviteCode: 'S044-ZZZZ-ZZZZ' });
    assert.equal(last.status, 429);
    rl.reset();
  });

  await t.test('admin API: header only, long key required, query string rejected', async () => {
    rl.reset();
    assert.equal((await api('codes?admin_key=' + encodeURIComponent(ADMIN))).status, 403);
    assert.equal((await api('codes', null, null, { 'x-admin-key': 'wrong' })).status, 403);
    const ok = await api('codes', null, null, { 'x-admin-key': ADMIN });
    assert.equal(ok.status, 200);
    assert.ok(Array.isArray(ok.codes));
    for (let i = 0; i < 25; i++) await api('codes', null, null, { 'x-admin-key': 'guess' + i });
    assert.equal((await api('codes', null, null, { 'x-admin-key': ADMIN })).status, 429);
    rl.reset();
  });

  await t.test('new invite codes use the 31-char alphabet', async () => {
    const res = await api('codes/generate', null, { count: 5 }, { 'x-admin-key': ADMIN });
    assert.equal(res.codes.length, 5);
    for (const c of res.codes) assert.match(c, /^S044-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}-[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{4}$/);
  });

  await t.test('oversized and malformed bodies get clean JSON errors without internals', async () => {
    const big = await raw('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'a@b.cc', password: 'x'.repeat(200 * 1024) }) });
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), { error: 'payload_too_large' });
    const bad = await raw('/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{oops' });
    assert.equal(bad.status, 400);
    const text = await bad.text();
    assert.equal(text, JSON.stringify({ error: 'invalid_json' }));
    assert.doesNotMatch(text, /at |node_modules|stack/);
  });

  await t.test('AI analysis: unsupported types rejected, per-minute limit protects the API bill', async () => {
    rl.reset();
    const png = Buffer.from('iVBORw0KGgo=', 'base64').toString('base64');
    assert.equal((await api('analysis', user.token, { image: png, mediaType: 'image/svg+xml' })).error, 'unsupported_image');
    assert.equal((await api('analysis', user.token, { prompt: 'x'.repeat(1001) })).error, 'prompt_too_long');
    const before = f.requests.length;
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await api('analysis', user.token, { image: png, mediaType: 'image/png' }));
    assert.deepEqual(results.slice(0, 2).map(r => r.status), [200, 200]);
    assert.equal(results[4].status, 429);
    assert.ok(f.requests.length - before <= 4, 'rate-limited calls must not reach Anthropic');
    rl.reset();
  });

  await t.test('signals are for members only', async () => {
    assert.equal((await api('signals')).status, 401);
    assert.equal((await api('signals', user.token)).status, 200);
  });
});
