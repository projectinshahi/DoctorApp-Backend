// OTP_BYPASS_EMAILS: allow-listed emails sign straight in from /login, every
// other email still gets the emailed code. Real HTTP, in-memory database.
// Run: node src/controllers/authOtpBypass.test.js
const assert = require('assert');
const path = require('path');

process.env.JWT_ACCESS_SECRET = 'test-access';
process.env.JWT_REFRESH_SECRET = 'test-refresh';
delete process.env.RESEND_API_KEY;
process.env.OTP_BYPASS_EMAILS = ' Tester@Example.com , other@example.com,,';

const users = [];
const sessions = [];
const pick = (row, select) =>
  row && (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row });
const matches = (row, where) => Object.entries(where).every(([k, v]) =>
  v && typeof v === 'object' && 'lt' in v ? row[k] < v.lt : row[k] === v);
const apply = (row, data) => Object.entries(data).forEach(([k, v]) => {
  row[k] = v && typeof v === 'object' && 'increment' in v ? row[k] + v.increment : v;
});
const fakeDb = {
  user: {
    findUnique: async ({ where, select }) => pick(users.find((u) => matches(u, where)), select),
    update: async ({ where, data }) => { const u = users.find((x) => matches(x, where)); apply(u, data); return u; },
    updateMany: async ({ where, data }) => {
      const hit = users.filter((u) => matches(u, where));
      hit.forEach((u) => apply(u, data));
      return { count: hit.length };
    },
  },
  session: {
    findFirst: async () => null,
    create: async ({ data }) => { const s = { id: sessions.length + 1, ...data }; sessions.push(s); return s; },
    update: async ({ where, data }) => Object.assign(sessions.find((s) => s.id === where.id), data),
    updateMany: async () => ({ count: 0 }),
  },
};
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };

let sends = 0;
const log = console.log;
console.log = (...a) => {
  if (/^\[email\].*verification code is \d{6}/.test(String(a[0]))) sends++; else log(...a);
};
const warnings = [];
console.warn = (...a) => warnings.push(a.join(' '));

const { hashPassword } = require('../services/auth.service');
const { isOtpBypassed } = require('./auth.controller');
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/auth', require('../routes/auth.routes'));

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}/api/auth`;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  try {
    const hash = await hashPassword('secret123');
    const row = (id, email, status = 'verified') =>
      ({ id, email, name: null, role: 'student', status, password: hash, emailOtpAttempts: 0 });
    users.push(row(1, 'tester@example.com'), row(2, 'normal@example.com'), row(3, 'other@example.com', 'blocked'));

    // The list is trimmed, case-insensitive, and ignores empty entries.
    assert.strictEqual(isOtpBypassed('tester@example.com'), true);
    assert.strictEqual(isOtpBypassed('normal@example.com'), false);
    assert.strictEqual(isOtpBypassed(''), false);

    // Listed + right password: a session at once, no code sent, a warning logged.
    const ok = await post('/login', { email: 'TESTER@example.com ', password: 'secret123', deviceId: 'D1' });
    assert.strictEqual(ok.status, 200);
    assert.ok(ok.body.accessToken && ok.body.refreshToken, 'tokens issued');
    assert.strictEqual(ok.body.otpRequired, undefined);
    assert.strictEqual(ok.body.user.email, 'tester@example.com');
    assert.strictEqual(sends, 0, 'no code emailed');
    assert.strictEqual(sessions.length, 1);
    assert.ok(warnings.some((w) => w.includes('OTP bypass used for user 1')));

    // Listed + wrong password: still refused.
    const wrong = await post('/login', { email: 'tester@example.com', password: 'nope12345', deviceId: 'D1' });
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual(wrong.body.error.code, 'INVALID_CREDENTIALS');

    // Listed but blocked: still refused.
    const blocked = await post('/login', { email: 'other@example.com', password: 'secret123', deviceId: 'D1' });
    assert.strictEqual(blocked.status, 403);
    assert.strictEqual(blocked.body.error.code, 'ACCOUNT_DEACTIVATED');

    // Not listed: the normal code step, no session.
    const normal = await post('/login', { email: 'normal@example.com', password: 'secret123', deviceId: 'D2' });
    assert.strictEqual(normal.status, 200);
    assert.strictEqual(normal.body.otpRequired, true);
    assert.strictEqual(normal.body.accessToken, undefined);
    assert.strictEqual(sends, 1, 'code emailed');
    assert.strictEqual(sessions.length, 1);

    // Unset: nobody bypasses.
    delete process.env.OTP_BYPASS_EMAILS;
    assert.strictEqual(isOtpBypassed('tester@example.com'), false);
    const off = await post('/login', { email: 'tester@example.com', password: 'secret123', deviceId: 'D1' });
    assert.strictEqual(off.body.otpRequired, true);

    log('authOtpBypass tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
