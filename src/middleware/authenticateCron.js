const { verifyAdminToken } = require('../services/adminAuth.service');

/**
 * Lets either an admin or the scheduler through.
 *
 * The scheduler has no login, so it carries a shared secret in a header. Admin
 * tokens still work, so the endpoint can be triggered by hand from the panel
 * when someone wants the reminders out now.
 */
async function authenticateCron(req, res, next) {
  const secret = process.env.CRON_SECRET;
  const supplied = req.headers['x-cron-key'];

  // Only when the secret is configured: an unset CRON_SECRET must not turn
  // into "anyone with no header may call this".
  if (secret && typeof supplied === 'string' && supplied === secret) {
    req.caller = 'scheduler';
    return next();
  }

  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) {
    const result = await verifyAdminToken(header.split(' ')[1]);
    if (result.ok) {
      req.admin = result.admin;
      req.caller = 'admin';
      return next();
    }
    if (result.status === 503) {
      return res.status(503).json({
        error: { code: 'SERVICE_UNAVAILABLE', message: result.message, status: 503 },
      });
    }
    // Any other refusal gets the 401 below.
  }

  return res.status(401).json({
    error: { code: 'UNAUTHORIZED', message: 'Admin token or scheduler key required', status: 401 },
  });
}

module.exports = authenticateCron;
