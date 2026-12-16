/**
 * JWT authentication middleware.
 *
 * Verifies the `Authorization: Bearer <token>` header and attaches the decoded
 * payload to `req.user`. Every account route sits behind this, so a controller
 * can trust `req.user.id` and never has to take a user id from the request
 * body — that is what keeps one user from reading or editing another's account.
 */

const jwt = require('jsonwebtoken');
require('dotenv').config();

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required.',
    });
  }

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    if (payload.type === 'customer' || payload.type === 'delivery_partner') {
      return res.status(401).json({
        success: false,
        message: 'Staff authentication required.',
      });
    }
    req.user = {
      id: payload.id,
      business_id: payload.business_id,
      username: payload.username,
      role: payload.role,
      location_id: payload.location_id ?? null,
      pwd_fp: payload.pwd_fp || null,
    };
    return next();
  } catch (error) {
    const expired = error.name === 'TokenExpiredError';
    return res.status(401).json({
      success: false,
      message: expired
        ? 'Your session has expired. Please sign in again.'
        : 'Invalid or malformed session token.',
    });
  }
}

module.exports = { requireAuth };
