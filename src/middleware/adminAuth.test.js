// Admin tokens end when the password changes or the admin is disabled or
// deleted. Real HTTP, against an in-memory stand-in for the database.
// Run: node src/middleware/adminAuth.test.js
const assert = require('assert');
const path = require('path');

process.env.ADMIN_JWT_SECRET = 'test-admin';
process.env.CRON_SECRET = 'test-cron';

const admins = [];
let dbCalls = 0;
let dbDown = false;
const pick = (row, select) =>
  row && (select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : { ...row });
const find = (where) => {
  dbCalls += 1;
  if (dbDown) throw new Error('database unreachable');
  return admins.find((a) => Object.entries(where).every(([k, v]) => a[k] === v)) ?? null;
};
const fakeDb = {
  admin: {
    findUnique: async ({ where, select }) => pick(find(where), select),
    update: async ({ where, data, select }) => pick(Object.assign(find(where), data), select),
  },
};
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };

const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const express = require('express');
const authenticateAdmin = require('./authenticateAdmin');
const authenticateCron = require('./authenticateCron');
const { adminLogin, getAdminProfile, changeAdminPassword } = require('../controllers/adminAuth.controller');

const app = express();
app.use(express.json());
app.post('/login', adminLogin);
app.get('/me', authenticateAdmin, getAdminProfile);
app.post('/me/password', authenticateAdmin, changeAdminPassword);
app.get('/whoami', authenticateAdmin, (req, res) => res.json(req.admin));
app.post('/cron', authenticateCron, (req, res) => res.json({ caller: req.caller, admin: req.admin ?? null }));

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}`;
  const call = async (method, p, { token, body, headers } = {}) => {
    const r = await fetch(base + p, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body && JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const login = async (password) => {
    const r = await call('POST', '/login', { body: { email: 'a@b.co', password } });
    assert.strictEqual(r.status, 200);
    return r.body.token;
  };
  const refused = async (token, status = 401) => {
    const r = await call('GET', '/whoami', { token });
    assert.strictEqual(r.status, status);
    assert.strictEqual(r.body.error.status, status);
    assert.strictEqual(typeof r.body.error.message, 'string');
    return r.body.error.message;
  };
  const sign = (claims, options) => jwt.sign(claims, 'test-admin', { expiresIn: '8h', ...options });
  const consoleError = console.error;

  try {
    const admin = {
      id: 1, email: 'a@b.co', name: 'A', role: 'admin', status: 'active',
      password: await bcrypt.hash('old-password', 4),
    };
    admins.push(admin);

    // A valid token passes, and req.admin keeps exactly its old fields.
    const token = await login('old-password');
    const who = await call('GET', '/whoami', { token });
    assert.strictEqual(who.status, 200);
    assert.deepStrictEqual(Object.keys(who.body).sort(), ['adminId', 'exp', 'iat', 'role']);
    assert.strictEqual(who.body.adminId, 1);
    // The bcrypt hash does not travel in the token.
    assert.ok(!JSON.stringify(jwt.decode(token)).includes(admin.password));

    // Missing, garbage, wrongly signed, expired.
    await refused(undefined);
    await refused('nonsense');
    await refused(jwt.sign(jwt.decode(token), 'another-secret'));
    const { iat, exp, ...claims } = jwt.decode(token);
    await refused(sign(claims, { expiresIn: -1 }));
    // Only HS256, even with the right secret.
    await refused(sign(claims, { algorithm: 'HS384' }));
    // Not an admin token: still the 403 it always was.
    await refused(sign({ ...claims, role: 'student' }), 403);

    // Issued before the fingerprint existed.
    await refused(sign({ adminId: 1, role: 'admin' }));

    // An id Prisma would throw on is a bad token, not a server error.
    dbCalls = 0;
    for (const adminId of ['1', 1.5, null, undefined, 2 ** 31, { gt: 0 }]) {
      await refused(sign({ ...claims, adminId }));
    }
    assert.strictEqual(dbCalls, 0);

    // Disabled, then enabled again.
    admin.status = 'inactive';
    await refused(token);
    admin.status = 'active';
    assert.strictEqual((await call('GET', '/me', { token })).status, 200);

    // No longer an admin in the database.
    admin.role = 'editor';
    await refused(token);
    admin.role = 'admin';

    // Database failure: neither let through nor a 401, which would sign the
    // admin out of the panel.
    console.error = () => {};
    dbDown = true;
    await refused(token, 503);
    const cronDown = await call('POST', '/cron', { token });
    assert.strictEqual(cronDown.status, 503);

    // The scheduler's key needs no database at all.
    dbCalls = 0;
    const cron = await call('POST', '/cron', { headers: { 'x-cron-key': 'test-cron' } });
    assert.deepStrictEqual(cron, { status: 200, body: { caller: 'scheduler', admin: null } });
    assert.strictEqual(dbCalls, 0);
    dbDown = false;
    console.error = consoleError;

    // An admin may trigger the cron endpoint by hand.
    const byHand = await call('POST', '/cron', { token });
    assert.strictEqual(byHand.status, 200);
    assert.strictEqual(byHand.body.caller, 'admin');
    assert.strictEqual(byHand.body.admin.adminId, 1);
    assert.strictEqual((await call('POST', '/cron', { headers: { 'x-cron-key': 'wrong' } })).status, 401);

    // A failed password change revokes nothing.
    const wrong = await call('POST', '/me/password', {
      token, body: { currentPassword: 'not-it-at-all', newPassword: 'new-password' },
    });
    assert.strictEqual(wrong.status, 401);
    assert.strictEqual((await call('GET', '/whoami', { token })).status, 200);

    // Changing the password kills every older token, on both middlewares; the
    // returned one and a fresh login work.
    const other = await login('old-password');
    const changed = await call('POST', '/me/password', {
      token, body: { currentPassword: 'old-password', newPassword: 'new-password' },
    });
    assert.strictEqual(changed.status, 200);
    await refused(token);
    await refused(other);
    const revokedCron = await call('POST', '/cron', { token });
    assert.strictEqual(revokedCron.status, 401);
    assert.strictEqual(revokedCron.body.error.code, 'UNAUTHORIZED');
    assert.strictEqual((await call('GET', '/me', { token: changed.body.token })).status, 200);
    assert.strictEqual((await call('POST', '/cron', { token: changed.body.token })).status, 200);
    assert.strictEqual((await call('GET', '/me', { token: await login('new-password') })).status, 200);

    // Deleted.
    admins.length = 0;
    await refused(changed.body.token);
    assert.strictEqual((await call('POST', '/cron', { token: changed.body.token })).status, 401);

    console.log('adminAuth: all checks passed');
  } catch (err) {
    console.error = consoleError;
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
});
