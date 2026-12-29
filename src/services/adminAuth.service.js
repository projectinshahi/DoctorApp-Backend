// Admin tokens: the one place they are signed and checked.
//
// There is no session row for admins, so the token itself carries a
// fingerprint of the password it was issued under. Every request compares it
// with the admin's current row, so changing the password, or disabling or
// deleting the admin, ends every token issued before it.
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const prisma = require('../db');

const TOKEN_TTL = '8h';
const MAX_INT = 2147483647; // admins.id is a Postgres int4; Prisma throws above it

// Keyed, because a JWT payload is readable by anyone holding it: the bcrypt
// hash, or a plain digest of it, must not travel inside.
function passwordFingerprint(passwordHash) {
  return crypto
    .createHmac('sha256', process.env.ADMIN_JWT_SECRET)
    .update(`admin-password:${passwordHash}`)
    .digest('hex');
}

// `admin.password` must be the hash that is stored now.
function signAdminToken(admin) {
  return jwt.sign(
    { adminId: admin.id, role: admin.role, pwf: passwordFingerprint(admin.password) },
    process.env.ADMIN_JWT_SECRET,
    { algorithm: 'HS256', expiresIn: TOKEN_TTL },
  );
}

const refuse = (status, message) => ({ ok: false, status, message });

/**
 * Resolves to { ok: true, admin: { adminId, role, iat, exp } } or
 * { ok: false, status, message }. Never rejects.
 *
 * 503 means the admin could not be looked up. It is kept apart from 401 so a
 * database blip does not sign the admin out of the panel.
 */
async function verifyAdminToken(token) {
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.ADMIN_JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    return refuse(401, 'Invalid or expired token');
  }

  const { pwf, ...claims } = decoded;
  if (claims.role !== 'admin') return refuse(403, 'Admin access required');

  // No `pwf`: issued before this check existed. Logging in again fixes it.
  const { adminId } = claims;
  if (!pwf || !Number.isInteger(adminId) || adminId < 1 || adminId > MAX_INT) {
    return refuse(401, 'Invalid or expired token');
  }

  let row;
  try {
    row = await prisma.admin.findUnique({
      where: { id: adminId },
      select: { password: true, role: true, status: true },
    });
  } catch (error) {
    console.error('Admin token lookup failed:', error);
    return refuse(503, 'Could not check your session. Please try again.');
  }

  if (!row) return refuse(401, 'This admin account no longer exists');
  if (row.status !== 'active') return refuse(401, 'Admin account is not active');
  if (row.role !== 'admin' || pwf !== passwordFingerprint(row.password)) {
    return refuse(401, 'Your session has ended. Please log in again.');
  }

  return { ok: true, admin: claims };
}

module.exports = { signAdminToken, verifyAdminToken };
