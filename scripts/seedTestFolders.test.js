// seedTestFolders.js: arguments, the reference tree, idempotent upsert against
// an in-memory folder table, and the main() paths that stop before any
// database connection. No database.
// Run: node scripts/seedTestFolders.test.js
const assert = require('assert');
const { TREE, parseArgs, flatten, upsertTree, main } = require('./seedTestFolders');

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

const HOST = 'ep-prod-123-pooler.c-5.aws.neon.tech';
const URL_ = `postgresql://owner:dbP4ssw0rd@${HOST}/proddb?sslmode=require`;

/** A testFolder table in memory, answering the calls upsertTree makes. */
function memoryDb(rows = []) {
  let nextId = rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const writes = [];
  return {
    rows, writes,
    testFolder: {
      async findFirst({ where }) {
        const want = where.name.equals.toLowerCase();
        const row = rows.find((r) => r.parentId === where.parentId && r.name.toLowerCase() === want);
        return row ? { id: row.id, sortOrder: row.sortOrder } : null;
      },
      async create({ data }) {
        const row = { id: nextId++, ...data };
        rows.push(row);
        writes.push(['create', row.name]);
        return { id: row.id, sortOrder: row.sortOrder };
      },
      async update({ where, data }) {
        const row = rows.find((r) => r.id === where.id);
        Object.assign(row, data);
        writes.push(['update', row.name]);
        return { id: row.id };
      },
    },
  };
}

test('arguments: --confirm-host required unless --dry-run; unknown refused', () => {
  assert.deepStrictEqual(parseArgs(['--confirm-host', HOST]), { dryRun: false, confirmHost: HOST });
  assert.deepStrictEqual(parseArgs([`--confirm-host=${HOST}`]), { dryRun: false, confirmHost: HOST });
  assert.deepStrictEqual(parseArgs(['--dry-run']), { dryRun: true });
  assert.deepStrictEqual(parseArgs(['-h']), { help: true });
  assert.match(parseArgs([]).error, /--confirm-host <db host> is required/);
  assert.match(parseArgs(['--confirm-host']).error, /needs a value/);
  assert.match(parseArgs(['--yes']).error, /Unknown argument/);
});

test('the tree matches the reference layout and order', () => {
  assert.deepStrictEqual(TREE.map((n) => n.name), ['GP License Exam', 'Specialist License Exam', 'General Mock Tests']);
  assert.strictEqual(TREE[0].children.length, 9);
  assert.strictEqual(TREE[0].children[0].name, 'DHA-GP');
  assert.strictEqual(TREE[1].children.length, 6);
  for (const specialty of TREE[1].children) {
    assert.strictEqual(specialty.children.length, 9, specialty.name);
    assert.strictEqual(specialty.children[0].name, 'DHA Exam');
  }
  const all = flatten(TREE);
  assert.strictEqual(all.length, 3 + 9 + 6 + 6 * 9);
  // Clean names: no sort prefixes, no double spaces, no surrounding spaces.
  for (const n of all) {
    assert(!/^(\d+-|z--)/i.test(n.name), n.name);
    assert(!/\s{2,}/.test(n.name) && n.name === n.name.trim(), n.name);
  }
  // Names are unique among siblings (the API and the unique index need it).
  const keys = all.map((n) => n.path.join(' / ').toLowerCase());
  assert.strictEqual(new Set(keys).size, keys.length);
});

test('upsert creates everything once, then is a no-op', async () => {
  const db = memoryDb();
  const first = await upsertTree(db, TREE);
  assert.deepStrictEqual(first, { created: 72, reordered: 0, kept: 0 });
  const dermDha = db.rows.find((r) => r.name === 'DHA Exam'
    && db.rows.find((p) => p.id === r.parentId).name === 'Dermatology');
  assert(dermDha, 'Specialist / Dermatology / DHA Exam exists');

  db.writes.length = 0;
  const second = await upsertTree(db, TREE);
  assert.deepStrictEqual(second, { created: 0, reordered: 0, kept: 72 });
  assert.deepStrictEqual(db.writes, [], 'a second run writes nothing');
});

test('existing folders are kept (case-insensitive), re-ordered, never renamed; extras untouched', async () => {
  const db = memoryDb([
    { id: 1, name: 'general mock tests', parentId: null, sortOrder: 0 },
    { id: 2, name: 'My own folder', parentId: null, sortOrder: 9 },
  ]);
  const stats = await upsertTree(db, TREE);
  assert.strictEqual(stats.reordered, 1);
  assert.strictEqual(stats.created, 71);
  const kept = db.rows.find((r) => r.id === 1);
  assert.deepStrictEqual([kept.name, kept.sortOrder], ['general mock tests', 2]);
  assert.deepStrictEqual(db.rows.find((r) => r.id === 2), { id: 2, name: 'My own folder', parentId: null, sortOrder: 9 });
});

test('main: help, dry run, and refusals before any connection', async () => {
  const out = [];
  const err = [];
  const run = (argv, env = {}) => main({ argv, env, log: (m) => out.push(m), logError: (m) => err.push(m) });

  assert.strictEqual(await run(['--help']), 0);
  assert.strictEqual(await run(['--dry-run']), 0);
  assert(out.join('\n').includes('Specialist License Exam'));
  assert(out.join('\n').includes('72 folders'));

  assert.strictEqual(await run([]), 1);
  assert.strictEqual(await run(['--confirm-host', HOST]), 1, 'no DATABASE_URL');
  assert.strictEqual(await run(['--confirm-host', 'other.host'], { DATABASE_URL: URL_ }), 2);
  assert(err.some((m) => /REFUSED/.test(m) && /does not match/.test(m)));
  assert(![...out, ...err].some((m) => String(m).includes('dbP4ssw0rd')), 'the DB password is never printed');
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${t.name}\n  ${error && error.stack}`);
    }
  }
  if (failed) {
    console.log(`seedTestFolders.test.js: ${failed} of ${tests.length} failed`);
    process.exitCode = 1;
  } else {
    console.log(`seedTestFolders.test.js: all ${tests.length} tests passed`);
  }
})();
