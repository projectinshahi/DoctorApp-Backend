// Tests folder tree: pure helpers, admin folder CRUD, and a test's folder on
// create/update/list (admin side only; student endpoints are untouched).
// Run: node src/controllers/testFolder.test.js
//
// No database: prisma is swapped for a recorder in require.cache before any
// controller loads, the same way adminStudentActions.test.js does it.
const assert = require('assert');
const path = require('path');

const log = [];
let handlers = {};
const DEFAULTS = { findMany: [], count: 0, groupBy: [] };
const model = (name) => new Proxy({}, {
  get: (_, op) => async (args) => {
    log.push({ model: name, op, args });
    const h = handlers[`${name}.${op}`];
    if (h) return typeof h === 'function' ? h(args) : h;
    return op in DEFAULTS ? DEFAULTS[op] : null;
  },
});
let transactions = 0;
const fakeDb = new Proxy({}, {
  get: (_, name) => (name === '$transaction'
    ? async (ops) => { transactions += 1; return Promise.all(ops); }
    : model(name)),
});
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };

const calls = (m, op) => log.filter((c) => c.model === m && (!op || c.op === op));
const reset = (next = {}) => { log.length = 0; handlers = next; transactions = 0; };

function fakeRes() {
  return {
    statusCode: 200, body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
async function call(fn, req) {
  const res = fakeRes();
  await fn({ params: {}, query: {}, body: {}, admin: { adminId: 1, role: 'admin' }, ...req }, res);
  return res;
}

const errors = [];
console.error = (...a) => errors.push(a.map(String).join(' '));

const folders = require('./testFolder.controller');
const testCtl = require('./test.controller');
const {
  normaliseName, parseParentId, childrenOf, pathTo, wouldCreateCycle, subtreeCounts, buildTree, countByFolder,
} = folders;

// The reference tree, trimmed: GP (1) > DHA-GP (2); Specialist (3) >
// Dermatology (4) > DHA Exam (5); General Mock Tests (6).
const TREE = [
  { id: 1, name: 'GP License Exam', parentId: null, sortOrder: 0 },
  { id: 2, name: 'DHA-GP', parentId: 1, sortOrder: 0 },
  { id: 3, name: 'Specialist License Exam', parentId: null, sortOrder: 1 },
  { id: 4, name: 'Dermatology', parentId: 3, sortOrder: 0 },
  { id: 5, name: 'DHA Exam', parentId: 4, sortOrder: 0 },
  { id: 6, name: 'General Mock Tests', parentId: null, sortOrder: 2 },
];

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── pure helpers ──

test('normaliseName trims, collapses spaces, rejects empty and too long', () => {
  assert.strictEqual(normaliseName('  Kuwait  Prometric Exam '), 'Kuwait Prometric Exam');
  assert.strictEqual(normaliseName('   '), null);
  assert.strictEqual(normaliseName(42), null);
  assert.strictEqual(normaliseName('x'.repeat(folders.MAX_NAME_LENGTH + 1)), null);
});

test('parseParentId: null/root/"" = top level, ids pass, junk is undefined', () => {
  for (const v of [null, undefined, '', 'root', 'null']) assert.strictEqual(parseParentId(v), null);
  assert.strictEqual(parseParentId('7'), 7);
  assert.strictEqual(parseParentId(7), 7);
  for (const v of ['abc', 0, -1, 1.5]) assert.strictEqual(parseParentId(v), undefined, String(v));
});

test('childrenOf sorts by sortOrder then name', () => {
  const list = [...TREE, { id: 9, name: 'Aaa', parentId: null, sortOrder: 2 }];
  assert.deepStrictEqual(childrenOf(list, null).map((f) => f.id), [1, 3, 9, 6]);
  assert.deepStrictEqual(childrenOf(list, 4).map((f) => f.id), [5]);
  assert.deepStrictEqual(childrenOf(list, 5), []);
});

test('pathTo walks root -> folder and survives a cycle', () => {
  assert.deepStrictEqual(pathTo(TREE, 5).map((p) => p.name), ['Specialist License Exam', 'Dermatology', 'DHA Exam']);
  assert.deepStrictEqual(pathTo(TREE, null), []);
  assert.deepStrictEqual(pathTo(TREE, 999), []);
  const loop = [{ id: 1, name: 'a', parentId: 2 }, { id: 2, name: 'b', parentId: 1 }];
  assert.strictEqual(pathTo(loop, 1).length, 2);
});

test('wouldCreateCycle: self and descendants are refused', () => {
  assert.strictEqual(wouldCreateCycle(TREE, 3, 3), true);
  assert.strictEqual(wouldCreateCycle(TREE, 3, 5), true);
  assert.strictEqual(wouldCreateCycle(TREE, 5, 1), false);
  assert.strictEqual(wouldCreateCycle(TREE, 5, null), false);
});

test('subtreeCounts adds descendants; buildTree nests', () => {
  const counts = countByFolder([{ folderId: 5 }, { folderId: 5 }, { folderId: 2 }, { folderId: null }]);
  assert.strictEqual(counts.get(null), 1);
  const totals = subtreeCounts(TREE, counts);
  assert.strictEqual(totals.get(3), 2);
  assert.strictEqual(totals.get(4), 2);
  assert.strictEqual(totals.get(1), 1);
  assert.strictEqual(totals.get(6), 0);
  const tree = buildTree(TREE);
  assert.deepStrictEqual(tree.map((f) => f.name), ['GP License Exam', 'Specialist License Exam', 'General Mock Tests']);
  assert.strictEqual(tree[1].children[0].children[0].name, 'DHA Exam');
});

// ── admin folder CRUD ──

test('list: flat with counts, tree, unfiled count, children + path for a parent', async () => {
  reset({
    'testFolder.findMany': TREE,
    'test.findMany': [{ folderId: 5 }, { folderId: null }, { folderId: null }],
  });
  const res = await call(folders.listFolders, { query: { parentId: '3' } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.unfiledCount, 2);
  assert.strictEqual(res.body.folders.length, 6);
  const spec = res.body.folders.find((f) => f.id === 3);
  assert.deepStrictEqual([spec.childCount, spec.testCount, spec.totalTestCount], [1, 0, 1]);
  assert.deepStrictEqual(res.body.children.map((f) => f.name), ['Dermatology']);
  assert.deepStrictEqual(res.body.path.map((p) => p.id), [3]);

  const bad = await call(folders.listFolders, { query: { parentId: 'x' } });
  assert.strictEqual(bad.statusCode, 400);
  reset({ 'testFolder.findMany': TREE });
  assert.strictEqual((await call(folders.listFolders, { query: { parentId: '99' } })).statusCode, 404);
});

test('create: appends after siblings, refuses blank, unknown parent and duplicate', async () => {
  reset({
    'testFolder.findUnique': { id: 1 },
    'testFolder.findFirst': (args) => (args.orderBy ? { sortOrder: 4 } : null),
    'testFolder.create': (args) => ({ id: 50, ...args.data }),
  });
  const ok = await call(folders.createFolder, { body: { name: ' OMSB-GP ', parentId: 1 } });
  assert.strictEqual(ok.statusCode, 201);
  assert.deepStrictEqual(calls('testFolder', 'create')[0].args.data, { name: 'OMSB-GP', parentId: 1, sortOrder: 5 });

  reset();
  assert.strictEqual((await call(folders.createFolder, { body: { name: '  ' } })).statusCode, 400);
  assert.strictEqual(calls('testFolder', 'create').length, 0);

  reset({ 'testFolder.findUnique': null });
  assert.strictEqual((await call(folders.createFolder, { body: { name: 'X', parentId: 9 } })).statusCode, 404);

  // Top-level clash, caught in code (NULL parents are distinct in the index),
  // case-insensitively.
  reset({ 'testFolder.findFirst': (args) => (args.orderBy ? null : { id: 6, name: 'General Mock Tests' }) });
  const dup = await call(folders.createFolder, { body: { name: 'general mock tests' } });
  assert.strictEqual(dup.statusCode, 409);
  const dupWhere = calls('testFolder', 'findFirst').find((c) => !c.args.orderBy).args.where;
  assert.strictEqual(dupWhere.parentId, null);
  assert.strictEqual(dupWhere.name.mode, 'insensitive');
  assert.strictEqual(calls('testFolder', 'create').length, 0);
});

test('update: rename, refuse moving into own descendant, refuse sibling clash', async () => {
  reset({
    'testFolder.findMany': TREE,
    'testFolder.update': (args) => ({ id: args.where.id, ...args.data }),
  });
  const renamed = await call(folders.updateFolder, { params: { folderId: '5' }, body: { name: 'DHA  Exam (2026)' } });
  assert.strictEqual(renamed.statusCode, 200);
  assert.strictEqual(calls('testFolder', 'update')[0].args.data.name, 'DHA Exam (2026)');

  reset({ 'testFolder.findMany': TREE });
  const cycle = await call(folders.updateFolder, { params: { folderId: '3' }, body: { parentId: 5 } });
  assert.strictEqual(cycle.statusCode, 400);
  assert.strictEqual(calls('testFolder', 'update').length, 0);

  reset({ 'testFolder.findMany': TREE, 'testFolder.findFirst': { id: 1, name: 'GP License Exam' } });
  const clash = await call(folders.updateFolder, { params: { folderId: '6' }, body: { name: 'gp license exam' } });
  assert.strictEqual(clash.statusCode, 409);
  assert.deepStrictEqual(calls('testFolder', 'findFirst')[0].args.where.NOT, { id: 6 });

  reset({ 'testFolder.findMany': TREE });
  assert.strictEqual((await call(folders.updateFolder, { params: { folderId: '5' }, body: {} })).statusCode, 400);
  assert.strictEqual((await call(folders.updateFolder, { params: { folderId: '77' }, body: { name: 'x' } })).statusCode, 404);
});

test('reorder: must list exactly the siblings; writes 0..n in one transaction', async () => {
  reset({ 'testFolder.findMany': [{ id: 1 }, { id: 3 }, { id: 6 }] });
  const ok = await call(folders.reorderFolders, { body: { parentId: null, orderedIds: [6, 1, 3] } });
  assert.strictEqual(ok.statusCode, 200);
  assert.strictEqual(transactions, 1);
  assert.deepStrictEqual(calls('testFolder', 'update').map((c) => [c.args.where.id, c.args.data.sortOrder]),
    [[6, 0], [1, 1], [3, 2]]);

  reset({ 'testFolder.findMany': [{ id: 1 }, { id: 3 }, { id: 6 }] });
  assert.strictEqual((await call(folders.reorderFolders, { body: { parentId: null, orderedIds: [6, 1] } })).statusCode, 400);
  assert.strictEqual((await call(folders.reorderFolders, { body: { parentId: null, orderedIds: [6, 1, 1] } })).statusCode, 400);
  assert.strictEqual((await call(folders.reorderFolders, { body: { parentId: null, orderedIds: [6, 1, 9] } })).statusCode, 400);
  assert.strictEqual(calls('testFolder', 'update').length, 0);
});

test('delete: only an empty folder; 409 names what is inside', async () => {
  reset({
    'testFolder.findUnique': { id: 4, name: 'Dermatology', parentId: 3, sortOrder: 0 },
    'testFolder.count': 1,
    'test.count': 2,
  });
  const full = await call(folders.deleteFolder, { params: { folderId: '4' } });
  assert.strictEqual(full.statusCode, 409);
  assert.match(full.body.error.message, /1 folder and 2 tests/);
  assert.strictEqual(calls('testFolder', 'delete').length, 0);

  reset({ 'testFolder.findUnique': { id: 5, name: 'DHA Exam', parentId: 4, sortOrder: 0 } });
  const ok = await call(folders.deleteFolder, { params: { folderId: '5' } });
  assert.strictEqual(ok.statusCode, 200);
  assert.deepStrictEqual(calls('testFolder', 'delete')[0].args.where, { id: 5 });

  reset({ 'testFolder.findUnique': null });
  assert.strictEqual((await call(folders.deleteFolder, { params: { folderId: '5' } })).statusCode, 404);
});

// ── a test's folder ──

const ADMIN_TEST = {
  id: 10, courseId: 1, courseTypeId: 2, name: 'Paper', isPublished: true, isLocked: true,
  totalQuestions: 5, _count: { questions: 5, attempts: 3 },
};

test('createTest stores folderId; unknown folder is 404 and nothing is created', async () => {
  const body = { name: 'Mock 1', totalQuestions: 5, durationMinutes: 60, folderId: 5 };
  reset({
    'course.findUnique': { id: 1 },
    'testFolder.findUnique': { id: 5 },
    'test.create': (args) => ({ ...ADMIN_TEST, ...args.data, _count: { questions: 0, attempts: 0 } }),
  });
  const ok = await call(testCtl.createTest, { params: { courseId: '1' }, body });
  assert.strictEqual(ok.statusCode, 201);
  assert.strictEqual(calls('test', 'create')[0].args.data.folderId, 5);

  reset({ 'course.findUnique': { id: 1 }, 'testFolder.findUnique': null });
  const missing = await call(testCtl.createTest, { params: { courseId: '1' }, body });
  assert.strictEqual(missing.statusCode, 404);
  assert.strictEqual(calls('test', 'create').length, 0);

  // No folder = unfiled, exactly as before folders existed.
  reset({
    'course.findUnique': { id: 1 },
    'test.create': (args) => ({ ...ADMIN_TEST, ...args.data, _count: { questions: 0, attempts: 0 } }),
  });
  await call(testCtl.createTest, { params: { courseId: '1' }, body: { ...body, folderId: undefined } });
  assert.strictEqual(calls('test', 'create')[0].args.data.folderId, null);
  assert.strictEqual(calls('testFolder').length, 0);
});

test('updateTest moves a sat, published paper without unpublishing it', async () => {
  reset({
    'test.findUnique': ADMIN_TEST,
    'testFolder.findUnique': { id: 2 },
    'test.update': (args) => ({ ...ADMIN_TEST, ...args.data }),
  });
  const moved = await call(testCtl.updateTest, { params: { testId: '10' }, body: { folderId: 2 } });
  assert.strictEqual(moved.statusCode, 200);
  assert.deepStrictEqual(calls('test', 'update')[0].args.data, { folderId: 2 });
  assert.strictEqual(moved.body.unpublished, false);

  reset({ 'test.findUnique': ADMIN_TEST, 'test.update': (args) => ({ ...ADMIN_TEST, ...args.data }) });
  const unfiled = await call(testCtl.updateTest, { params: { testId: '10' }, body: { folderId: null } });
  assert.strictEqual(unfiled.statusCode, 200);
  assert.deepStrictEqual(calls('test', 'update')[0].args.data, { folderId: null });

  reset({ 'test.findUnique': ADMIN_TEST });
  assert.strictEqual((await call(testCtl.updateTest, { params: { testId: '10' }, body: { folderId: 'x' } })).statusCode, 400);
});

test('admin listTests filters by folderId, "none" = unfiled', async () => {
  reset();
  await call(testCtl.listTests, { query: { folderId: 'none' } });
  assert.strictEqual(calls('test', 'findMany')[0].args.where.folderId, null);
  reset();
  await call(testCtl.listTests, { query: { folderId: '5', courseId: '1' } });
  assert.deepStrictEqual(calls('test', 'findMany')[0].args.where, { courseId: 1, folderId: 5 });
  reset();
  assert.strictEqual((await call(testCtl.listTests, { query: { folderId: 'x' } })).statusCode, 400);
});

(async () => {
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
    } catch (error) {
      failed += 1;
      process.stdout.write(`FAIL ${t.name}\n  ${error && error.stack}\n`);
    }
  }
  if (errors.length) process.stdout.write(`(console.error during run: ${errors.length})\n${errors.join('\n')}\n`);
  if (failed) {
    process.stdout.write(`testFolder.test.js: ${failed} of ${tests.length} failed\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`testFolder.test.js: all ${tests.length} tests passed\n`);
  }
})();
