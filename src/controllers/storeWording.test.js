// Text the student app shows verbatim must state facts, not urge a purchase:
// store builds may not (student app, core/config/store_policy.dart).
// Run: node src/controllers/storeWording.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

require.cache[path.resolve(__dirname, '../db.js')] = { exports: {} };
require.cache[path.resolve(__dirname, '../services/push.service.js')] = { exports: {} };
const { reminderPayload } = require('./expiryReminder.controller');

const URGES = /\b(subscribe|renew|buy|upgrade|purchase|pay|razorpay|website)\b/i;

for (const [daysLeft, when] of [[0, 'today'], [1, 'tomorrow'], [6, 'in 6 days']]) {
  const payload = reminderPayload({ courseTitle: 'MBBS', daysLeft, subscriptionId: 3, courseId: 2 });
  assert.deepStrictEqual(payload, {
    title: `Your MBBS plan ends ${when}`,
    body: 'Your lessons, tests and rapid recall stay open until then.',
    data: { type: 'subscription_expiring', subscriptionId: 3, courseId: 2, daysLeft },
  });
  assert.ok(!URGES.test(payload.title + payload.body));
}

// Every literal `message:` in the controllers that answer students with a lock.
for (const file of ['comment', 'selected-course', 'rapidRecall', 'testAttempt']) {
  const source = fs.readFileSync(path.join(__dirname, `${file}.controller.js`), 'utf8');
  const messages = [...source.matchAll(/(?:message: |deny\(\d+, )(['"`])(.*?)\1/g)].map((m) => m[2]);
  assert.ok(messages.some((m) => /is locked\./.test(m)), `${file}: lock message found`);
  for (const message of messages) assert.ok(!URGES.test(message), `${file}: ${message}`);
}

console.log('storeWording.test.js: all passed');
