// The JSON body limit: long MCQs in a 100-question bulk create used to pass
// express.json()'s default 100kb and come back 413 "request entity too large".
// Real HTTP, no database.
// Run: node src/middleware/jsonBody.test.js
const assert = require('assert');
const express = require('express');
const { jsonBody, JSON_BODY_LIMIT } = require('./jsonBody');
const errorHandler = require('./errorHandler');

const app = express();
app.post('/default', express.json(), (req, res) => res.json({ ok: true }));
app.post('/bulk', jsonBody, (req, res) => res.status(201).json({ received: req.body.questions.length }));
app.use(errorHandler);

// A long MCQ: ~3 KB of question, options and explanation.
const longQuestion = (i) => ({
  questionText: `Q${i} ` + 'A long clinical vignette. '.repeat(60),
  explanation: 'Because of the pathophysiology described. '.repeat(30),
  options: ['A', 'B', 'C', 'D'].map((l) => ({ optionText: `${l} ` + 'option text '.repeat(10), isCorrect: l === 'A' })),
});

const quietError = console.error;
console.error = () => {};

const server = app.listen(0, async () => {
  const base = `http://localhost:${server.address().port}`;
  const post = async (p, body) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    return { status: r.status, body: await r.json() };
  };
  try {
    assert.strictEqual(JSON_BODY_LIMIT, '5mb');

    const hundred = JSON.stringify({ questions: Array.from({ length: 100 }, (_, i) => longQuestion(i)) });
    assert.ok(hundred.length > 100 * 1024 && hundred.length < 5 * 1024 * 1024, `size ${hundred.length}`);

    // The old default refuses it: this is what the admin saw.
    const before = await post('/default', hundred);
    assert.strictEqual(before.status, 413);

    // The raised limit accepts it.
    const after = await post('/bulk', hundred);
    assert.strictEqual(after.status, 201);
    assert.strictEqual(after.body.received, 100);

    // Past 5mb: a clear 413 in the usual error shape.
    const huge = JSON.stringify({ questions: [{ questionText: 'x'.repeat(6 * 1024 * 1024) }] });
    const tooBig = await post('/bulk', huge);
    assert.strictEqual(tooBig.status, 413);
    assert.deepStrictEqual(tooBig.body, {
      error: {
        message: 'This upload is too big to send at once. Try fewer questions per upload.',
        status: 413,
        code: 'PAYLOAD_TOO_LARGE',
      },
    });

    // Other errors keep the old shape.
    const bad = await post('/bulk', '{not json');
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.body.error.status, 400);
    assert.ok(typeof bad.body.error.message === 'string');

    console.log('jsonBody tests passed');
  } catch (e) {
    console.error = quietError;
    console.error(e);
    process.exitCode = 1;
  } finally {
    server.close();
  }
});
