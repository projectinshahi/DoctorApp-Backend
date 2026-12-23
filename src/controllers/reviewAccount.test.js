// REVIEW_ACCOUNT_EMAILS: listed (App Store / Play review) accounts may sign in
// on a second device while the first is active, and the first stays signed
// in. Every other account keeps the one-device rule. Real HTTP, in-memory
// database. Run: node src/controllers/reviewAccount.test.js
const assert = require('assert');
const path = require('path');

process.env.JWT_ACCESS_SECRET = 'test-access';
process.env.JWT_REFRESH_SECRET = 'test-refresh';
delete process.env.RESEND_API_KEY;
process.env.OTP_BYPASS_EMAILS = 'review@example.com,normal@example.com';
process.env.REVIEW_ACCOUNT_EMAILS = ' Review@Example.com ,,';

const users = [];
const sessions = [];
const pick = (row, select) =>
  row && (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row });
const matches = (row, where) => Object.entries(where).every(([k, v]) => row[k] === v);
const fakeDb = {
  user: {
    findUnique: async ({ where, select }) => pick(users.find((u) => matches(u, where)), select),
    update: async ({ where, data }) => Object.assign(users.find((u) => matches(u, where)), data),
    updateMany: async () => ({ count: 0 }),
  },
  session: {
    findFirst: async ({ where }) => {
      const live = sessions.filter((s) => matches(s, where));
      return live.length ? pick(live[live.length - 1]) : null;
    },
    create: async ({ data }) => {
      const now = new Date();
      const s = { id: sessions.length + 1, createdAt: now, lastSeenAt: now, revokedAt: null, ...data };
      sessions.push(s);
      return s;
    },
    update: async ({ where, data }) => Object.assign(sessions.find((s) => s.id === where.id), data),
    updateMany: async ({ where, data }) => {
      const hit = sessions.filter((s) => matches(s, where));
      hit.forEach((s) => Object.assign(s, data));
      return { count: hit.length };
    },
  },
};
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };
console.warn = () => {};

const { hashPassword } = require('../services/auth.service');
const { isReviewAccount } = require('./auth.controller');
const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/auth', require('../routes/auth.routes'));

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}/api/auth`;
  const login = async (email, deviceId) => {
    const r = await fetch(`${base}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'secret123', deviceId }),
    });
    return { status: r.status, body: await r.json() };
  };
  const live = (userId) => sessions.filter((s) => s.userId === userId && s.revokedAt === null);
  try {
    const hash = await hashPassword('secret123');
    const row = (id, email) => ({ id, email, name: null, role: 'student', status: 'verified', password: hash, emailOtpAttempts: 0 });
    users.push(row(1, 'review@example.com'), row(2, 'normal@example.com'));

    // Trimmed, case-insensitive, empty entries ignored; OTP bypass alone does
    // not make an account a review account.
    assert.strictEqual(isReviewAccount('review@example.com'), true);
    assert.strictEqual(isReviewAccount(' REVIEW@example.com'), true);
    assert.strictEqual(isReviewAccount('normal@example.com'), false);
    assert.strictEqual(isReviewAccount(''), false);
    assert.strictEqual(isReviewAccount(undefined), false);

    // Review account: iPhone, then iPad while the iPhone is active — both
    // allowed, and both sessions stay live.
    const phone = await login('review@example.com', 'IPHONE');
    assert.strictEqual(phone.status, 200);
    const pad = await login('review@example.com', 'IPAD');
    assert.strictEqual(pad.status, 200, 'second device allowed');
    assert.ok(pad.body.accessToken);
    assert.strictEqual(pad.body.signedOutOtherDevice, false);
    assert.strictEqual(live(1).length, 2, 'first device not signed out');

    // Normal account: the second device is refused while the first is active.
    const a = await login('normal@example.com', 'PHONE-A');
    assert.strictEqual(a.status, 200);
    const b = await login('normal@example.com', 'PHONE-B');
    assert.strictEqual(b.status, 409);
    assert.strictEqual(b.body.error.code, 'SESSION_ACTIVE_ELSEWHERE');
    assert.strictEqual(live(2).length, 1);

    // Unset: the review account is back under the rule.
    delete process.env.REVIEW_ACCOUNT_EMAILS;
    assert.strictEqual(isReviewAccount('review@example.com'), false);
    const off = await login('review@example.com', 'ANDROID');
    assert.strictEqual(off.status, 409);
    assert.strictEqual(off.body.error.code, 'SESSION_ACTIVE_ELSEWHERE');

    console.log('reviewAccount tests passed');
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
