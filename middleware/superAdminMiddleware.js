const jwt = require('jsonwebtoken');
require('dotenv').config();

const JWT_SECRET = process.env.JWT_SECRET || 'super_secret_pos_key_2024';

function requireSuperAdmin(req, res, next) {
  let token = null;

  const header = req.headers.authorization || '';
  if (header.startsWith('Bearer ')) {
    token = header.substring(7).trim();
  } else if (req.headers['x-access-token']) {
    token = req.headers['x-access-token'];
  } else if (req.query && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Super Admin authentication required.',
    });
  }

  try {
    const payload = jwt.verify(token, JWT_SECRET);

    if (payload.role !== 'superadmin') {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Access restricted to Super Admin only.',
      });
    }

    req.superAdmin = {
      id: payload.id,
      username: payload.username,
      role: payload.role,
    };

    return next();
  } catch (error) {
    const expired = error.name === 'TokenExpiredError';
    return res.status(401).json({
      success: false,
      message: expired
        ? 'Session expired. Please log in again.'
        : 'Invalid or malformed Super Admin session token.',
    });
  }
}

module.exports = { requireSuperAdmin, JWT_SECRET };
