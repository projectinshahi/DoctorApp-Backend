// The admin's view of a filter quiz's questions and counts.
// Run: node src/controllers/quizPool.test.js
//
// Reproduces "0 of 0 questions used" / "No question in the bank matches" for
// an MCQ subject whose 144 CSV-uploaded questions students were being served:
// GET /api/quizzes carried no counters and GET /api/quizzes/:id/questions
// returned an empty list for every filter (un-pinned) quiz.
//
// No database: prisma is swapped for a recorder in require.cache before the
// controller loads, as fullAccess.test.js does.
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
const fakeDb = new Proxy({}, { get: (_, name) => model(name) });
require.cache[path.resolve(__dirname, '../db.js')] = { exports: fakeDb };

const reset = (next = {}) => { log.length = 0; handlers = next; };
const calls = (m, op) => log.filter((c) => c.model === m && c.op === op);

function fakeRes() {
  return {
    statusCode: 200, body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
async function call(fn, req) {
  const res = fakeRes();
  await fn({ params: {}, query: {}, body: {}, ...req }, res);
  return res;
}

const errors = [];
console.error = (...a) => errors.push(a.map(String).join(' '));

const quiz = require('./quiz.controller');

// The "Neurology" MCQ subject: filter quiz on subject 7 / topic 70, no cap.
const NEURO = { id: 41, title: 'Neurology', subjectId: 7, topicId: 70, examTag: null, questionCount: null, status: 'active' };
const POOL = Array.from({ length: 144 }, (_, i) => ({ id: 1000 + i, questionText: `Q${i}`, options: [] }));

(async () => {
  // ── GET /api/quizzes/:id/questions?pool=1 on a filter quiz lists the pool ──
  reset({
    'quiz.findUnique': NEURO,
    'quizQuestion.findMany': [],
    'question.findMany': (args) => {
      assert.deepStrictEqual(args.where, { subjectId: 7, topicId: 70, status: 'active' },
        'the pool is exactly what students are served from');
      return POOL;
    },
  });
  let res = await call(quiz.listQuizQuestions, { params: { id: '41' }, query: { pool: '1' } });
  assert.strictEqual(res.statusCode, 200, errors.join('\n'));
  assert.strictEqual(res.body.mode, 'filter');
  assert.strictEqual(res.body.totalQuestions, 144);
  assert.strictEqual(res.body.questions.length, 144);
  assert.strictEqual(res.body.questions[0].id, 1000);

  // Without ?pool the old contract stands (backup export/restore read it as
  // "nothing pinned"), and the bank is not even queried.
  reset({ 'quiz.findUnique': NEURO, 'quizQuestion.findMany': [] });
  res = await call(quiz.listQuizQuestions, { params: { id: '41' } });
  assert.strictEqual(res.body.mode, 'filter');
  assert.strictEqual(res.body.totalQuestions, 0);
  assert.deepStrictEqual(res.body.questions, []);
  assert.strictEqual(calls('question', 'findMany').length, 0);

  // A pinned quiz is unchanged by the flag: its pins, in order, never the pool.
  reset({
    'quiz.findUnique': NEURO,
    'quizQuestion.findMany': [
      { displayOrder: 0, question: { id: 5 } },
      { displayOrder: 1, question: { id: 3 } },
    ],
  });
  res = await call(quiz.listQuizQuestions, { params: { id: '41' }, query: { pool: 'true' } });
  assert.strictEqual(res.body.mode, 'manual');
  assert.deepStrictEqual(res.body.questions.map((q) => q.id), [5, 3]);
  assert.strictEqual(calls('question', 'findMany').length, 0);

  // ── GET /api/quizzes carries the counters the MCQ subject card prints ──
  const capped = { ...NEURO, id: 42, title: 'Capped', questionCount: 20 };
  const pinned = { ...NEURO, id: 43, title: 'Pinned', topicId: 71 };
  const tagged = { ...NEURO, id: 44, title: 'Tagged', examTag: 'dha' };
  const empty = { ...NEURO, id: 45, title: 'Empty', topicId: 99 };
  reset({
    'quiz.findMany': [NEURO, capped, pinned, tagged, empty],
    'quizQuestion.findMany': [{ quizId: 43 }, { quizId: 43 }, { quizId: 43 }],
    'question.groupBy': [
      { subjectId: 7, topicId: 70, _count: { id: 144 } },
      { subjectId: 7, topicId: 71, _count: { id: 50 } },
    ],
    'question.count': 12,
  });
  res = await call(quiz.listQuizzes, {});
  assert.strictEqual(res.statusCode, 200, errors.join('\n'));
  const byId = Object.fromEntries(res.body.quizzes.map((q) => [q.id, q]));

  assert.strictEqual(byId[41].availableQuestions, 144, 'was 0: the card read "0 of 0"');
  assert.strictEqual(byId[41].servedQuestions, 144);
  assert.strictEqual(byId[41].mode, 'filter');
  assert.strictEqual(byId[41].isUnderfilled, false);

  assert.strictEqual(byId[42].servedQuestions, 20, 'capped by questionCount');
  assert.strictEqual(byId[42].availableQuestions, 144);

  assert.strictEqual(byId[43].mode, 'manual', 'pins win over the topic pool');
  assert.strictEqual(byId[43].availableQuestions, 3);

  assert.strictEqual(byId[44].availableQuestions, 12, 'examTag counted individually');
  assert.strictEqual(calls('question', 'count').length, 1);

  assert.strictEqual(byId[45].availableQuestions, 0);

  // The pool groupBy only counts active questions, like the serve.
  assert.strictEqual(calls('question', 'groupBy')[0].args.where.status, 'active');
  // Pins only count active questions, like countAvailableQuestions.
  assert.deepStrictEqual(calls('quizQuestion', 'findMany')[0].args.where.question, { status: 'active' });

  // An empty list makes no count queries.
  reset({ 'quiz.findMany': [] });
  res = await call(quiz.listQuizzes, {});
  assert.deepStrictEqual(res.body.quizzes, []);
  assert.strictEqual(log.length, 1);

  // Flag parsing.
  assert.strictEqual(quiz.readPoolFlag({ pool: '1' }), true);
  assert.strictEqual(quiz.readPoolFlag({ pool: 'TRUE' }), true);
  assert.strictEqual(quiz.readPoolFlag({ pool: '0' }), false);
  assert.strictEqual(quiz.readPoolFlag({}), false);

  console.log('quizPool.test.js: all assertions passed');
})().catch((e) => {
  console.log(errors.join('\n'));
  console.log(e);
  process.exit(1);
});
