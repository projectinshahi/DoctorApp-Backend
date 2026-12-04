// Rate limits for the auth endpoints: password guessing, OTP guessing and
// email bombing (each OTP costs a Resend send).
//
// The counters live in memory (express-rate-limit's MemoryStore): they reset
// when the process restarts and are not shared between instances. Fine for a
// single Render instance; a shared store (e.g. Redis) would be needed to scale
// out.
const { rateLimit, ipKeyGenerator, MemoryStore } = require('express-rate-limit');

const MINUTE = 60 * 1000;
const WINDOW_15_MIN = 15 * MINUTE;
const DAY = 24 * 60 * MINUTE;

// Express 5 leaves req.body undefined when no JSON body is sent, and the
// auth controllers read req.body.email straight away. An empty object turns
// that crash (500) into their normal "email is required" 400.
function ensureBody(req, res, next) {
  if (req.body == null || typeof req.body !== 'object') req.body = {};
  next();
}

// 429 in the backend's usual { error: { code, message, status } } shape.
function handler(message) {
  return (req, res) => {
    const resetTime = req.rateLimit && req.rateLimit.resetTime;
    const retryAfter = resetTime
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : Math.ceil(WINDOW_15_MIN / 1000);
    res.status(429).json({
      error: { code: 'RATE_LIMITED', message, status: 429, retryAfter },
    });
  };
}

const TOO_MANY = 'Too many attempts. Please wait a few minutes and try again.';

function emailOrIp(req) {
  const raw = req.body && req.body.email;
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return email ? `email:${email}` : `ip:${ipKeyGenerator(req.ip)}`;
}

// Every limiter's store (the same MemoryStore express-rate-limit uses by
// default), kept so tests can clear the counters with resetRateLimits().
const stores = [];
function newStore() {
  const store = new MemoryStore();
  stores.push(store);
  return store;
}

// Clears every limiter's counters. For tests only: a test file sends many auth
// requests in one process and would otherwise hit the production limits.
async function resetRateLimits() {
  await Promise.all(stores.map((s) => s.resetAll()));
}

// Each call makes a limiter with its own counters, so every route gets its
// own budget.
function perIp(limit, windowMs = WINDOW_15_MIN, message = TOO_MANY) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    store: newStore(),
    handler: handler(message),
  });
}

function perEmail(limit, windowMs = WINDOW_15_MIN, message = TOO_MANY, extra = {}) {
  return rateLimit({
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: emailOrIp,
    store: newStore(),
    handler: handler(message),
    ...extra,
  });
}

// One shared counter across every endpoint that emails a code (register,
// login, resend-otp, forgot-password): at most 10 a day per account. Failed
// requests (wrong password, email taken, ...) send no code, so they are not
// counted.
const otpDailyPerEmail = perEmail(
  10,
  DAY,
  'Too many verification codes requested for this email today. Please try again tomorrow.',
  { skipFailedRequests: true },
);

module.exports = { ensureBody, perIp, perEmail, otpDailyPerEmail, resetRateLimits };
