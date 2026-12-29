const { verifyAdminToken } = require('../services/adminAuth.service');

async function authenticateAdmin(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      error: { message: 'Missing or invalid authorization header', status: 401 },
    });
  }

  const result = await verifyAdminToken(authHeader.split(' ')[1]);

  if (!result.ok) {
    return res.status(result.status).json({
      error: { message: result.message, status: result.status },
    });
  }

  req.admin = result.admin; // { adminId, role, iat, exp }
  next();
}

module.exports = authenticateAdmin;
