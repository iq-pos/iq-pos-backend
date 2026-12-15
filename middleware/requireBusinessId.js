const db = require('../config/db');
const jwt = require('jsonwebtoken');

/**
 * Mandatory Business ID Validation Middleware (Business ID First).
 *
 * Enforces that every POS API request:
 * 1. Provides a valid business_id (via Header, Query Param, Request Body, or Token).
 * 2. FIRST DATABASE OPERATION: Performs an indexed lookup on the Business (users) table:
 *    SELECT id, business_id, company_name, status FROM users WHERE business_id = ? LIMIT 1
 * 3. Immediately stops processing (400 / 404 / 403) if missing, not found, or inactive.
 * 4. Binds validated business_id to req.businessId and req.business before any controller runs.
 */
async function requireBusinessId(req, res, next) {
  // 1. Extract candidate business_id from all supported channels
  let candidate =
    req.headers['x-business-id'] ||
    req.headers['x-business_id'] ||
    req.headers['business-id'] ||
    req.headers['business_id'] ||
    req.query.business_id ||
    req.query.businessId ||
    req.body?.business_id ||
    req.body?.businessId ||
    req.user?.business_id ||
    req.customer?.business_id;

  if (!candidate && req.headers?.authorization && req.headers.authorization.startsWith('Bearer ')) {
    try {
      const rawToken = req.headers.authorization.split(' ')[1];
      const decoded = jwt.decode(rawToken);
      if (decoded && (decoded.business_id || decoded.businessId)) {
        candidate = decoded.business_id || decoded.businessId;
      }
    } catch {
      // ignore
    }
  }

  if (Array.isArray(candidate)) {
    candidate = candidate[0];
  }

  const businessId = candidate != null ? String(candidate).trim() : '';

  // 2. Reject immediately if missing or empty
  if (!businessId) {
    return res.status(400).json({
      success: false,
      message: 'business_id is required.',
      error: 'MISSING_BUSINESS_ID',
    });
  }

  try {
    // 3. FIRST DATABASE OPERATION: Query dedicated businesses table
    let rows = [];
    try {
      [rows] = await db.execute(
        `SELECT id, business_id, company_name, owner_name, email, phone, status, default_location_id
         FROM businesses 
         WHERE business_id = ? 
         LIMIT 1`,
        [businessId]
      );
    } catch (bizErr) {
      const code = bizErr?.code || bizErr?.errors?.[0]?.code || '';
      const isSchemaOrMissingTable =
        code === 'ER_NO_SUCH_TABLE' || code === 'ER_BAD_FIELD_ERROR';
      if (!isSchemaOrMissingTable) {
        throw bizErr;
      }
      rows = [];
    }

    // Fallback to users table if businesses table hasn't recorded this tenant yet
    if (!rows || rows.length === 0) {
      [rows] = await db.execute(
        `SELECT id, business_id, company_name, owner_name, email, phone, 'Active' AS status 
         FROM users 
         WHERE business_id = ? 
         ORDER BY (CASE WHEN role = 'Admin' THEN 0 ELSE 1 END), id ASC 
         LIMIT 1`,
        [businessId]
      );
    }

    // 4. Validate existence
    if (!rows || rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Business '${businessId}' not found.`,
        error: 'BUSINESS_NOT_FOUND',
      });
    }

    const business = rows[0];

    // 5. Validate status
    if (business.status && String(business.status).toLowerCase() === 'inactive') {
      return res.status(403).json({
        success: false,
        message: `Business '${businessId}' is currently inactive.`,
        error: 'BUSINESS_INACTIVE',
      });
    }

    // 6. Bind validated business to request for downstream controller use
    req.businessId = businessId;
    req.business = business;

    // Synchronize req.user / req.query / req.body if not already present
    if (!req.user) {
      req.user = { business_id: businessId };
    } else if (!req.user.business_id) {
      req.user.business_id = businessId;
    }

    return next();
  } catch (error) {
    const nested = Array.isArray(error?.errors) ? error.errors[0] : null;
    const errCode = error?.code || nested?.code || '';
    const detail = error?.message || nested?.message || errCode || 'Database error';
    console.error(`[requireBusinessId] Error validating business '${businessId}':`, error);

    if (
      errCode === 'ECONNREFUSED' ||
      errCode === 'ETIMEDOUT' ||
      errCode === 'ENOTFOUND' ||
      errCode === 'ECONNRESET' ||
      errCode === 'PROTOCOL_CONNECTION_LOST' ||
      error?.name === 'AggregateError'
    ) {
      return res.status(503).json({
        success: false,
        message: `Database connection unavailable (${detail}). Please check that MySQL/MariaDB is running and accepting connections on port 3306.`,
        error: detail,
      });
    }

    return res.status(500).json({
      success: false,
      message: 'Failed to validate business ID.',
      error: detail,
    });
  }
}

module.exports = { requireBusinessId };
