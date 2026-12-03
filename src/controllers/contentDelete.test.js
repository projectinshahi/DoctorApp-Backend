// Deleting syllabus containers: chapter (QBank topic / Videos subject), exam
// type and course. lessons.chapterId is ON DELETE RESTRICT, so each refuses
// with a 409 and a readable reason while lessons remain, and maps a Prisma
// foreign-key error (P2003) to 409 instead of a bare 500.
// Run: node src/controllers/contentDelete.test.js
//
// No database: prisma is swapped for a recorder in require.cache before any
// controller loads, the same way testFolder.test.js does it.
const assert = require('assert');
const path = require('path');

const log = [];
let handlers = {};
const DEFAULTS = { findMany: [], count: 0 };
const model = (name) => new Proxy({}, {
  get: (_, op) => async (args) => {
    log.push({ model: name, op, args });
    const h = handlers[`${name}.${op}`];
    if (h) return typeof h === 'function' ? h(args) : h;
    return op in DEFAULTS ? DEFAULTS[op] : null;
  },
});
const fakeDb = new Proxy({}, { get: (_, name) => model(name) });
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };

const calls = (m, op) => log.filter((c) => c.model === m && (!op || c.op === op));
const reset = (next = {}) => { log.length = 0; handlers = next; };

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

const { deleteChapter } = require('./chapter.controller');
const { deleteCourse, deleteCourseType } = require('./course.controller');

const fkError = () => Object.assign(new Error('Foreign key constraint violated'), { code: 'P2003' });
const CHAPTER = { id: 7, courseTypeId: 3, title: 'testing syllabus' };

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

// ── chapter ──

test('deleteChapter: a chapter with lessons is refused with 409 and a count', async () => {
  reset({ 'chapter.findUnique': CHAPTER, 'lesson.count': 1 });
  const res = await call(deleteChapter, { params: { courseTypeId: '3', chapterId: '7' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(res.body.lessonCount, 1);
  assert.match(res.body.error.message, /"testing syllabus" still has 1 lesson \(/);
  assert.deepStrictEqual(calls('lesson', 'count')[0].args, { where: { chapterId: 7 } });
  assert.strictEqual(calls('chapter', 'delete').length, 0, 'never tries the delete');
});

test('deleteChapter: plural wording', async () => {
  reset({ 'chapter.findUnique': CHAPTER, 'lesson.count': 4 });
  const res = await call(deleteChapter, { params: { courseTypeId: '3', chapterId: '7' } });
  assert.match(res.body.error.message, /still has 4 lessons/);
});

test('deleteChapter: an empty chapter is deleted', async () => {
  reset({ 'chapter.findUnique': CHAPTER, 'lesson.count': 0 });
  const res = await call(deleteChapter, { params: { courseTypeId: '3', chapterId: '7' } });
  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(calls('chapter', 'delete')[0].args, { where: { id: 7 } });
  assert.strictEqual(res.body.chapterId, 7);
});

test('deleteChapter: a foreign-key error (lesson added meanwhile) is 409, not 500', async () => {
  reset({ 'chapter.findUnique': CHAPTER, 'lesson.count': 0, 'chapter.delete': () => { throw fkError(); } });
  const res = await call(deleteChapter, { params: { courseTypeId: '3', chapterId: '7' } });
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error.message, /still has lessons/);
});

test('deleteChapter: other errors stay 500', async () => {
  reset({ 'chapter.findUnique': CHAPTER, 'lesson.count': 0, 'chapter.delete': () => { throw new Error('boom'); } });
  const res = await call(deleteChapter, { params: { courseTypeId: '3', chapterId: '7' } });
  assert.strictEqual(res.statusCode, 500);
});

test('deleteChapter: wrong exam type is 404, bad ids 400', async () => {
  reset({ 'chapter.findUnique': CHAPTER });
  assert.strictEqual((await call(deleteChapter, { params: { courseTypeId: '9', chapterId: '7' } })).statusCode, 404);
  assert.strictEqual(calls('lesson', 'count').length, 0);
  reset();
  assert.strictEqual((await call(deleteChapter, { params: { courseTypeId: 'x', chapterId: '7' } })).statusCode, 400);
});

// ── exam type ──

const COURSE_TYPE = { id: 3, courseId: 1, title: 'DHA' };

test('deleteCourseType: refused with 409 while its chapters hold lessons', async () => {
  reset({ 'courseType.findUnique': COURSE_TYPE, 'lesson.count': 2 });
  const res = await call(deleteCourseType, { params: { courseId: '1', courseTypeId: '3' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(res.body.lessonCount, 2);
  assert.match(res.body.error.message, /"DHA" still has 2 lessons/);
  assert.deepStrictEqual(calls('lesson', 'count')[0].args, { where: { chapter: { courseTypeId: 3 } } });
  assert.strictEqual(calls('courseType', 'delete').length, 0);
});

test('deleteCourseType: no lessons → deleted; P2003 → 409', async () => {
  reset({ 'courseType.findUnique': COURSE_TYPE, 'lesson.count': 0 });
  let res = await call(deleteCourseType, { params: { courseId: '1', courseTypeId: '3' } });
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(calls('courseType', 'delete').length, 1);

  reset({ 'courseType.findUnique': COURSE_TYPE, 'lesson.count': 0, 'courseType.delete': () => { throw fkError(); } });
  res = await call(deleteCourseType, { params: { courseId: '1', courseTypeId: '3' } });
  assert.strictEqual(res.statusCode, 409);
});

test('deleteCourseType: exam type of another course is 400 and nothing is counted', async () => {
  reset({ 'courseType.findUnique': COURSE_TYPE });
  const res = await call(deleteCourseType, { params: { courseId: '2', courseTypeId: '3' } });
  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(calls('lesson', 'count').length, 0);
});

// ── course ──

test('deleteCourse: refused with 409 while any lesson remains (course or exam-type chapters)', async () => {
  reset({ 'course.findUnique': { id: 1, title: 'GP' }, 'lesson.count': 5 });
  const res = await call(deleteCourse, { params: { id: '1' } });
  assert.strictEqual(res.statusCode, 409);
  assert.strictEqual(res.body.lessonCount, 5);
  assert.deepStrictEqual(calls('lesson', 'count')[0].args, {
    where: { chapter: { OR: [{ courseId: 1 }, { courseType: { courseId: 1 } }] } },
  });
  assert.strictEqual(calls('course', 'delete').length, 0);
});

test('deleteCourse: empty course is deleted; P2003 (e.g. subscribed plan) → 409', async () => {
  reset({ 'course.findUnique': { id: 1 }, 'lesson.count': 0 });
  let res = await call(deleteCourse, { params: { id: '1' } });
  assert.strictEqual(res.statusCode, 200);

  reset({ 'course.findUnique': { id: 1 }, 'lesson.count': 0, 'course.delete': () => { throw fkError(); } });
  res = await call(deleteCourse, { params: { id: '1' } });
  assert.strictEqual(res.statusCode, 409);
  assert.match(res.body.error.message, /cannot be deleted/);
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
  if (failed) {
    if (errors.length) process.stdout.write(`(console.error during run: ${errors.length})\n${errors.join('\n')}\n`);
    process.stdout.write(`contentDelete.test.js: ${failed} of ${tests.length} failed\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`contentDelete.test.js: all ${tests.length} tests passed\n`);
  }
})();
