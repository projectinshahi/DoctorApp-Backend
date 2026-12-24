// Account deletion and the profile picture: which asset is removed, when, and
// what a failure on either side does.
// Run: node src/services/account.test.js
//
// No database and no Cloudinary: both are stubbed in require.cache before the
// service loads.
const assert = require('assert');
const path = require('path');

const CLOUD = 'our-cloud';
const SECRET = 'dummy-secret';
Object.assign(process.env, {
  CLOUDINARY_CLOUD_NAME: CLOUD, CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: SECRET,
});

const steps = [];
let avatarUrl = null;
let dbFails = false;
let destroy = async () => ({ result: 'ok' });

require.cache[path.resolve(__dirname, '../db.js')] = {
  exports: {
    user: {
      findUnique: async () => { steps.push('read'); return { avatarUrl }; },
      delete: () => 'user.delete',
    },
    session: { deleteMany: () => 'session.deleteMany' },
    subscription: { deleteMany: () => 'subscription.deleteMany' },
    $transaction: async () => {
      if (dbFails) throw new Error('db down');
      steps.push('commit');
    },
  },
};
require.cache[path.resolve(__dirname, '../config/cloudinary.js')] = {
  exports: {
    config: () => ({ cloud_name: CLOUD }),
    uploader: {
      destroy: (publicId, options) => { steps.push({ publicId, options }); return destroy(); },
    },
  },
};

const errors = [];
console.error = (...a) => errors.push(a.map(String).join(' '));

const { deleteUserAccount } = require('./account.service');
const { getUploadSignature } = require('../controllers/upload.controller');

const url = (rest, cloud = CLOUD) => `https://res.cloudinary.com/${cloud}/${rest}`;
const OWN = url('image/upload/v1700000000/user-avatars/7/abc123.jpg');

async function remove(value) {
  steps.length = 0; errors.length = 0; avatarUrl = value;
  await deleteUserAccount(7);
}
const destroyed = () => steps.filter((s) => typeof s === 'object');

(async () => {
  // ── own avatar: read, commit, then delete exactly that asset ──
  await remove(OWN);
  assert.deepStrictEqual(steps, ['read', 'commit', {
    publicId: 'user-avatars/7/abc123',
    options: { resource_type: 'image', invalidate: true, timeout: 5000 },
  }]);
  assert.deepStrictEqual(errors, []);

  // ── everything else leaves Cloudinary alone, and still deletes the account ──
  const ignored = {
    'no avatar': null,
    'empty': '',
    'Google photo': 'https://lh3.googleusercontent.com/a/user-avatars/7/abc123.jpg',
    'another cloud': url('image/upload/v1/user-avatars/7/abc123.jpg', 'other-cloud'),
    'lookalike host': OWN.replace('res.cloudinary.com', 'res.cloudinary.com.evil.test'),
    'plain http': OWN.replace('https:', 'http:'),
    'lesson thumbnail': url('image/upload/v1/lesson_thumbnails/abc123.jpg'),
    'question image': url('image/upload/v1/question_images/abc123.png'),
    'lesson video': url('video/upload/v1/lesson_videos/abc123.mp4'),
    'video in the avatar folder': url('video/upload/v1/user-avatars/7/abc123.mp4'),
    'lesson media behind the avatar path': url('image/upload/v1/user-avatars/7/../../lesson_thumbnails/x.jpg'),
    'encoded traversal': url('image/upload/v1/user-avatars/7/..%2F..%2Flesson_thumbnails%2Fx.jpg'),
    'avatar path inside lesson media': url('image/upload/v1/lesson_thumbnails/user-avatars/7/x.jpg'),
    'another user': url('image/upload/v1/user-avatars/8/abc123.jpg'),
    'id with the same prefix': url('image/upload/v1/user-avatars/77/abc123.jpg'),
    'old shared folder, owner unknown': url('image/upload/v1/user-avatars/abc123.jpg'),
    'deeper path': url('image/upload/v1/user-avatars/7/8/abc123.jpg'),
    'query string': `${OWN}?x=1`,
    'trailing newline': `${OWN}\n`,
  };
  for (const [name, value] of Object.entries(ignored)) {
    await remove(value);
    assert.deepStrictEqual(steps, ['read', 'commit'], name);
  }

  // ── Cloudinary failing never fails the deletion, and logs nothing personal ──
  const failures = [
    async () => { throw { error: { message: `Timeout on ${OWN}`, http_code: 499 } }; },
    async () => { throw new Error(`boom user-avatars/7/abc123`); },
    () => { throw new Error('sync boom'); },
    async () => ({ result: 'error' }),
    async () => undefined,
  ];
  for (const failure of failures) {
    destroy = failure;
    await remove(OWN);
    assert.strictEqual(destroyed().length, 1);
    assert.strictEqual(errors.length, 1, 'logged once');
    assert.ok(!/abc123|user-avatars|cloudinary\.com|\b7\b/.test(errors[0]), errors[0]);
  }
  destroy = async () => ({ result: 'not found' });
  await remove(OWN);
  assert.deepStrictEqual(errors, [], 'already gone is success');

  // ── the database failing keeps the picture and reports the failure ──
  dbFails = true;
  await assert.rejects(remove(OWN), /db down/);
  assert.deepStrictEqual(steps, ['read']);
  dbFails = false;

  // ── the signature pins uploads to the student's own folder ──
  let body;
  const res = { status() { return this; }, json(b) { body = b; return this; } };
  await getUploadSignature({ user: { userId: 7 } }, res);
  assert.strictEqual(body.folder, 'user-avatars/7');
  assert.strictEqual(body.signature, require('cloudinary').v2.utils.api_sign_request(
    { timestamp: body.timestamp, folder: 'user-avatars/7' }, SECRET));

  process.stdout.write('account.test.js: all passed\n');
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
