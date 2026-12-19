'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

// Email enabled for this process only (each test file runs in its own process)
process.env.RESEND_API_KEY = 're_test_only';
process.env.MAIL_FROM = 'Society 044 <no-reply@mail.example.test>';
const fixture = require('./fixture.cjs');

test('email verification and password reset', async t => {
  const f = await fixture();
  t.after(f.close);
  const rl = require('../lib/rate-limit');

  const api = async (path, token, body) => {
    const res = await fetch(f.url + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, ...await res.json() };
  };
  const lastCode = to => {
    const m = f.mails.filter(x => x.to.includes(to)).at(-1);
    assert.ok(m, 'no email sent to ' + to);
    return m.subject.match(/^(\d{6}) /)[1];
  };
  const ageCodes = () => f.sql.query("UPDATE email_codes SET created_at = NOW() - INTERVAL '2 minutes'");

  const email = 'Member@Example.test', norm = 'member@example.test', password = 'first-password-1';
  const invite = await f.approve('55600100', 71);

  await t.test('UI config advertises email features', async () => {
    assert.deepEqual(await api('auth/config'), { status: 200, emailVerification: true, passwordReset: true });
  });

  await t.test('register sends a code instead of creating the account', async () => {
    const r = await api('register', null, { email, password, inviteCode: invite });
    assert.equal(r.ok, true); assert.equal(r.verify, true); assert.equal(r.email, norm);
    assert.equal(r.token, undefined);
    assert.equal((await f.sql.query('SELECT * FROM users')).rows.length, 0);
    assert.equal((await f.sql.query('SELECT used_by FROM invite_codes WHERE code=$1', [invite])).rows[0].used_by, null, 'invite not consumed yet');
    const mail = f.mails.at(-1);
    assert.equal(mail.host, 'api.resend.com');
    assert.equal(mail.auth, 'Bearer re_test_only');
    assert.equal(mail.from, 'Society 044 <no-reply@mail.example.test>');
    assert.deepEqual(mail.to, [norm]);
    assert.match(mail.subject, /^\d{6} — код подтверждения Society 044$/);
    assert.ok(mail.html.includes(lastCode(norm)) && mail.text.includes(lastCode(norm)));
    const row = (await f.sql.query('SELECT code_hash, payload FROM email_codes')).rows[0];
    assert.match(row.code_hash, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(row).includes(password), 'plain password must never be stored');
    assert.ok(!JSON.stringify(row).includes(lastCode(norm)), 'plain code must never be stored');
  });

  await t.test('resend is throttled for 60 seconds', async () => {
    const r = await api('register', null, { email, password, inviteCode: invite });
    assert.equal(r.status, 429); assert.equal(r.error, 'code_cooldown'); assert.ok(r.retryAfter > 0);
  });

  await t.test('wrong codes count down, then the code dies', async () => {
    const good = lastCode(norm);
    const wrong = good === '000000' ? '111111' : '000000';
    for (let left = 4; left >= 1; left--) {
      const r = await api('register/confirm', null, { email, code: wrong });
      assert.equal(r.error, 'code_invalid'); assert.equal(r.attemptsLeft, left);
    }
    assert.equal((await api('register/confirm', null, { email, code: wrong })).error, 'code_expired');
    assert.equal((await api('register/confirm', null, { email, code: good })).error, 'code_expired', 'burnt code stays dead');
  });

  let token;
  await t.test('new code creates a verified account and consumes the invite', async () => {
    await ageCodes(); rl.reset();
    assert.equal((await api('register', null, { email, password, inviteCode: invite })).verify, true);
    const r = await api('register/confirm', null, { email: 'MEMBER@example.test', code: lastCode(norm) });
    assert.equal(r.ok, true); assert.ok(r.token);
    token = r.token;
    const u = (await f.sql.query('SELECT email, email_verified FROM users')).rows[0];
    assert.deepEqual(u, { email: norm, email_verified: true });
    assert.notEqual((await f.sql.query('SELECT used_by FROM invite_codes WHERE code=$1', [invite])).rows[0].used_by, null);
    assert.equal((await f.sql.query('SELECT * FROM email_codes')).rows.length, 0, 'code is single use');
    assert.equal((await api('me', token)).email, norm);
  });

  await t.test('forgot password answers the same for unknown emails and sends nothing', async () => {
    const before = f.mails.length;
    const r = await api('password/forgot', null, { email: 'nobody@example.test' });
    assert.equal(r.ok, true);
    assert.equal(f.mails.length, before);
  });

  await t.test('reset with code changes the password and signs out every device', async () => {
    rl.reset();
    const other = await api('login', null, { email, password });
    assert.equal(other.ok, true);
    assert.equal((await api('password/forgot', null, { email: 'member@EXAMPLE.test' })).ok, true);
    const mail = f.mails.at(-1);
    assert.match(mail.subject, /код для смены пароля/);
    assert.equal((await api('password/reset', null, { email, code: lastCode(norm), password: 'short' })).error, 'password_too_short');
    const r = await api('password/reset', null, { email, code: lastCode(norm), password: 'second-password-2' });
    assert.equal(r.ok, true); assert.ok(r.token);
    assert.equal((await api('me', token)).status, 401, 'old session revoked');
    assert.equal((await api('me', other.token)).status, 401, 'other device revoked');
    assert.equal((await api('me', r.token)).email, norm);
    assert.equal((await api('login', null, { email, password })).status, 401, 'old password dead');
    assert.equal((await api('login', null, { email, password: 'second-password-2' })).ok, true);
    assert.equal((await api('password/reset', null, { email, code: lastCode(norm), password: 'third-password-3' })).error, 'code_expired', 'reset code is single use');
  });

  await t.test('reset unlocks an account locked by failed logins', async () => {
    rl.reset();
    for (let i = 0; i < 8; i++) await api('login', null, { email, password: 'nope-' + i });
    assert.equal((await api('login', null, { email, password: 'second-password-2' })).status, 429);
    await ageCodes();
    await api('password/forgot', null, { email });
    assert.equal((await api('password/reset', null, { email, code: lastCode(norm), password: 'fourth-password-4' })).ok, true);
    assert.equal((await api('login', null, { email, password: 'fourth-password-4' })).ok, true);
  });

  await t.test('failed delivery is reported and leaves no usable code', async () => {
    rl.reset(); await ageCodes();
    const code2 = await f.approve('55600200', 72);
    f.mail.fail = true;
    try {
      const r = await api('register', null, { email: 'late@example.test', password, inviteCode: code2 });
      assert.equal(r.status, 503); assert.equal(r.error, 'mail_unavailable');
    } finally { f.mail.fail = false; }
    assert.equal((await f.sql.query("SELECT * FROM email_codes WHERE email='late@example.test'")).rows.length, 0);
    assert.equal((await api('register', null, { email: 'late@example.test', password, inviteCode: code2 })).verify, true, 'no cooldown after a failed send');
  });

  await t.test('per-email hourly cap stops mail bombing', async () => {
    rl.reset();
    const before = f.mails.length;
    let last;
    for (let i = 0; i < 6; i++) { await ageCodes(); last = await api('password/forgot', null, { email }); }
    assert.equal(last.ok, true, 'still no account-existence signal');
    assert.equal(f.mails.length - before, 5, 'exactly 5 mails per hour, the 6th is dropped');
  });
});
