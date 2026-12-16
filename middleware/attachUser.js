/**
 * Optional authentication.
 *
 * Decodes `Authorization: Bearer <token>` when one is present and attaches
 * `req.user` (for staff/terminals) or `req.customer` (for smart ordering customers),
 * but lets the request through when it is absent or invalid.
 */

const jwt = require('jsonwebtoken');
require('dotenv').config();

function attachUser(req, res, next) {
  const header = req.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  if (scheme !== 'Bearer' || !token) return next();

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET || 'secret');
    if (payload.type === 'customer') {
      req.customer = {
        id: payload.id ?? null,
        name: payload.name ?? null,
        phone: payload.phone ?? null,
        business_id: payload.business_id ? String(payload.business_id).trim() : null,
      };
      return next();
    }

    if (payload.type === 'delivery_partner') {
      req.deliveryPartner = {
        id: payload.id ?? null,
        name: payload.name ?? null,
        phone: payload.phone ?? null,
        business_id: payload.business_id ? String(payload.business_id).trim() : null,
        location_id: payload.location_id != null ? Number(payload.location_id) : null,
      };
      return next();
    }

    req.user = {
      id: payload.id ?? null,
      business_id: payload.business_id ? String(payload.business_id).trim() : null,
      username: payload.username ?? null,
      role: payload.role ?? null,
      location_id: payload.location_id ?? null,
    };
  } catch (error) {
    // An expired token is treated exactly like no token: the request proceeds
    // anonymously rather than failing, since these routes allow that.
  }

  return next();
}

module.exports = { attachUser };
