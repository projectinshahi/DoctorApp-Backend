// Argument and decision logic of createReviewAccount.js, plus the main() paths
// that stop before any database connection. No database.
// Run: node scripts/createReviewAccount.test.js
const assert = require('assert');
const { parseArgs, decideAction, main, PASSWORD_ENV } = require('./createReviewAccount');

const PW = 'Review#Pass2026';
const HOST = 'ep-prod-123-pooler.c-5.aws.neon.tech';
const URL_ = `postgresql://owner:dbP4ssw0rd@${HOST}/proddb?sslmode=require`;
let passed = 0;
const test = async (name, fn) => { await fn(); passed++; };

(async () => {
  await test('valid arguments, email lower-cased, default name', () => {
    assert.deepStrictEqual(parseArgs([' AppReview.Apple@Example.com ', PW, '--confirm-host', HOST]), {
      email: 'appreview.apple@example.com', password: PW, passwordSource: 'argument',
      reset: false, name: 'App Review', confirmHost: HOST,
    });
    const r = parseArgs(['a@b.co', PW, `--confirm-host=${HOST}`, '--reset', '--name', 'Apple Review']);
    assert.strictEqual(r.reset, true);
    assert.strictEqual(r.name, 'Apple Review');
  });
  await test('password from env with -', () => {
    assert.strictEqual(parseArgs(['a@b.co', '-', '--confirm-host', HOST], { [PASSWORD_ENV]: PW }).password, PW);
    assert.match(parseArgs(['a@b.co', '-', '--confirm-host', HOST], {}).error, /not set/);
  });
  await test('bad arguments refused without echoing them', () => {
    assert.match(parseArgs(['a@b.co', 'short', '--confirm-host', HOST]).error, /at least 8/);
    assert.match(parseArgs(['nope', PW, '--confirm-host', HOST]).error, /not a valid email/);
    assert.match(parseArgs(['a@b.co', PW]).error, /--confirm-host <db host> is required/);
    assert.match(parseArgs(['a@b.co', PW, '--confirm-host']).error, /needs a value/);
    const unknown = parseArgs(['a@b.co', PW, '--confirm-host', HOST, '--Secret123']).error;
    assert.match(unknown, /Unknown option/);
    assert.ok(!unknown.includes('Secret123'));
    assert.deepStrictEqual(parseArgs(['-h']), { help: true });
  });
  await test('decideAction', () => {
    assert.deepStrictEqual(decideAction(null, false), { action: 'create' });
    assert.deepStrictEqual(decideAction(null, true), { action: 'create' });
    assert.strictEqual(decideAction({ id: 4, status: 'verified' }, false).action, 'refuse');
    assert.deepStrictEqual(decideAction({ id: 4, status: 'unverified' }, true), { action: 'update' });
    assert.strictEqual(decideAction({ id: 4, status: 'blocked' }, true).action, 'refuse');
  });
  await test('main refuses a host mismatch before connecting, never printing secrets', async () => {
    const out = [];
    const code = await main({
      argv: ['a@b.co', PW, '--confirm-host', 'wrong-host.example'],
      env: { DATABASE_URL: URL_ }, log: (m) => out.push(m), logError: (m) => out.push(m),
    });
    assert.strictEqual(code, 2);
    const text = out.join('\n');
    assert.match(text, /REFUSED/);
    assert.ok(!text.includes(PW) && !text.includes('dbP4ssw0rd'));
  });
  await test('main without DATABASE_URL', async () => {
    const code = await main({ argv: ['a@b.co', PW, '--confirm-host', HOST], env: {}, log: () => {}, logError: () => {} });
    assert.strictEqual(code, 1);
  });
  console.log(`createReviewAccount.test.js: ${passed} passed`);
})().catch((err) => { console.error(err); process.exitCode = 1; });
