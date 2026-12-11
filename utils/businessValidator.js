const db = require('../config/db');

/**
 * Get default registered business ID dynamically from an active business.
 * Avoids any hardcoded fallback values.
 */
async function getDefaultBusinessId() {
  try {
    const [bizRows] = await db.execute(
      "SELECT business_id FROM businesses WHERE status != 'Inactive' AND business_id IS NOT NULL AND business_id != '' ORDER BY id ASC LIMIT 1"
    );
    if (bizRows.length > 0 && bizRows[0].business_id) {
      return String(bizRows[0].business_id).trim();
    }
  } catch (_) {}

  try {
    const [rows] = await db.execute(
      "SELECT business_id FROM users WHERE role = 'Admin' AND business_id IS NOT NULL AND business_id != '' ORDER BY id ASC LIMIT 1"
    );
    if (rows.length > 0 && rows[0].business_id) {
      return String(rows[0].business_id).trim();
    }
  } catch (_) {}
  return '';
}

/**
 * Resolve business ID from a request object across all potential sources:
 * 1. Authenticated user session (req.user.business_id)
 * 2. Request body (business_id or businessId)
 * 3. Query string (business_id or businessId)
 * 4. Header (x-business-id)
 */
function resolveBusinessIdFromReq(req) {
  const candidate = (req.user && req.user.business_id)
    || req.body?.business_id
    || req.body?.businessId
    || req.query?.business_id
    || req.query?.businessId
    || req.headers?.['x-business-id'];
  return candidate ? String(candidate).trim() : null;
}

/**
 * Validate that a given business ID exists and is active.
 * Queries the users table for an Admin or active user registered with this business_id.
 *
 * @param {string} businessId
 * @returns {Promise<{ valid: boolean, message?: string, businessId?: string, companyName?: string }>}
 */
async function validateBusinessId(businessId) {
  if (!businessId || String(businessId).trim() === '') {
    return { valid: false, message: 'Business ID is required.' };
  }
  const cleanId = String(businessId).trim();
  try {
    let rows = [];
    try {
      [rows] = await db.execute(
        "SELECT id, business_id, company_name, status FROM businesses WHERE business_id = ? LIMIT 1",
        [cleanId]
      );
    } catch (_) {
      rows = [];
    }

    if (!rows || rows.length === 0) {
      [rows] = await db.execute(
        "SELECT id, business_id, company_name, 'Active' AS status FROM users WHERE business_id = ? LIMIT 1",
        [cleanId]
      );
    }

    if (rows.length === 0) {
      return { valid: false, message: `Business '${cleanId}' does not exist.` };
    }
    if (rows[0].status === 'Inactive') {
      return { valid: false, message: `Business '${cleanId}' is currently inactive.` };
    }
    return {
      valid: true,
      businessId: cleanId,
      companyName: rows[0].company_name || 'Restaurant',
    };
  } catch (err) {
    return { valid: false, message: 'Failed to validate business: ' + err.message };
  }
}

module.exports = {
  getDefaultBusinessId,
  resolveBusinessIdFromReq,
  validateBusinessId,
};
