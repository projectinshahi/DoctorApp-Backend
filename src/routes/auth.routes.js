
const express = require('express');
const router = express.Router();
const {
  googleSignIn, appleSignIn, refreshAccessToken, logout,
  register, login, verifyLoginOtp, verifyOtp, resendOtp, forgotPassword, resetPassword,
} = require('../controllers/auth.controller');
const { adminLogin } = require('../controllers/adminAuth.controller');
const authenticateStudent = require('../middleware/authenticateStudent'); // adjust path
const { ensureBody, perIp, perEmail, otpDailyPerEmail } = require('../middleware/rateLimit');

// Rate limits, each route with its own counters (15-minute windows unless
// noted): 20 per IP on credential/OTP routes, 60 per IP on /refresh, 5 per
// email on routes that check a password or send an email, plus one shared cap
// of 10 code emails per account per day (otpDailyPerEmail).
router.post('/register', ensureBody, perIp(20), perEmail(5), otpDailyPerEmail, register);
router.post('/login', ensureBody, perIp(20), perEmail(5), otpDailyPerEmail, login);
router.post('/login/verify-otp', ensureBody, perIp(20), verifyLoginOtp);
router.post('/verify-otp', ensureBody, perIp(20), verifyOtp);
router.post('/resend-otp', ensureBody, perIp(20), perEmail(5), otpDailyPerEmail, resendOtp);
router.post('/forgot-password', ensureBody, perIp(20), perEmail(5), otpDailyPerEmail, forgotPassword);
router.post('/reset-password', ensureBody, perIp(20), resetPassword);
router.post('/google', ensureBody, perIp(20), googleSignIn);
router.post('/apple', ensureBody, perIp(20), appleSignIn);
// Android's Apple sign-in runs in a browser. Apple form-posts the result
// here, and this hands it straight back to the app; the token in it is then
// checked by POST /apple like any other.
router.post('/apple/callback', express.urlencoded({ extended: false }), (req, res) => {
  const params = new URLSearchParams(req.body).toString();
  res.redirect(307, `intent://callback?${params}#Intent;package=com.drskmsacademy.app;scheme=signinwithapple;end`);
});
router.post('/admin/login', ensureBody, perIp(20), perEmail(5), adminLogin);
router.post('/refresh', ensureBody, perIp(60), refreshAccessToken); // NEW — no auth middleware, the refresh token itself is the credential
router.post('/logout', authenticateStudent, logout);

module.exports = router;