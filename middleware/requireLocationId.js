const db = require('../config/db');
const { attachUser } = require('./attachUser');
const {
  LOCATION_SELECT_FIELDS,
  extractRawLocationId,
  isAllLocationsToken,
  getDefaultLocationForBusiness,
  getAuthorizedLocationsForUser,
  resolveLocationIdFromContext,
} = require('../utils/locationValidator');

/**
 * Location validation & authorization middleware.
 *
 * Must run AFTER `requireBusinessId` (`req.businessId` set).
 * Populates:
 *  - `req.allowedLocationIds`: integer[] authorized for this business/user
 *  - `req.authorizedLocations`: full location rows authorized for this business/user
 *  - `req.locationScope`: `'single'` | `'all'`
 *  - `req.locationId`: number | null (`null` only when `req.locationScope === 'all'`)
 *  - `req.location`: selected location row when `'single'`
 *
 * Backward compatibility:
 *  - Legacy excluded clients (POS app, subterminals, Smart Ordering customer web)
 *    that omit `location_id` resolve cleanly via terminal/table/floor/shift context
 *    or the business's default location.
 */
async function requireLocationId(req, res, next) {
  try {
    if ((!req.user || (!req.user.role && !req.user.id)) && req.headers?.authorization) {
      attachUser(req, res, () => {});
    }

    const businessId = req.businessId;
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required before validating location.',
      });
    }

    const user = req.user || null;
    const isStaff = Boolean(user && String(user.role || '').trim() === 'Staff');

    // Authorized locations: Admins can inspect active + inactive locations of their business;
    // Staff are restricted strictly to active locations mapped in user_locations.
    const authorizedLocations = await getAuthorizedLocationsForUser(businessId, user, db, {
      includeInactive: !isStaff,
    });
    const allowedLocationIds = authorizedLocations.map((l) => Number(l.id));

    if (isStaff && allowedLocationIds.length === 0) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: No active locations are assigned to this staff account.',
      });
    }

    req.authorizedLocations = authorizedLocations;
    req.allowedLocationIds = allowedLocationIds;
    req.locationIds = allowedLocationIds;

    const rawLoc = extractRawLocationId(req);

    // Case 1: Caller explicitly passed 'all' (Admin Panel multi-location filter view)
    if (isAllLocationsToken(rawLoc)) {
      req.locationScope = 'all';
      req.locationId = null;
      req.location = null;
      return next();
    }

    // Case 2: Caller explicitly passed a specific numeric location_id
    if (rawLoc !== null) {
      const parsedId = parseInt(rawLoc, 10);
      if (!Number.isFinite(parsedId) || parsedId <= 0 || String(parsedId) !== String(rawLoc).trim()) {
        return res.status(400).json({
          success: false,
          message: `Invalid location_id "${rawLoc}".`,
        });
      }

      const [rows] = await db.execute(
        `SELECT ${LOCATION_SELECT_FIELDS}
           FROM locations
          WHERE id = ? AND business_id = ?
          LIMIT 1`,
        [parsedId, businessId]
      );

      if (rows.length === 0) {
        // Check if ID exists under another business to return accurate 403/404 without leaking details
        const [foreignRows] = await db.execute(
          'SELECT id FROM locations WHERE id = ? LIMIT 1',
          [parsedId]
        );
        if (foreignRows.length > 0) {
          return res.status(403).json({
            success: false,
            message: 'Forbidden: You do not have access to this location.',
          });
        }
        return res.status(404).json({
          success: false,
          message: `Location #${parsedId} not found.`,
        });
      }

      const locRow = rows[0];
      if (isStaff && !allowedLocationIds.includes(Number(locRow.id))) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Your account is not authorized for this location.',
        });
      }

      req.locationScope = 'single';
      req.locationId = Number(locRow.id);
      req.location = locRow;
      return next();
    }

    // Case 3: Omitted by caller -> derive from terminal/table/floor/shift context or default location
    let resolvedId = await resolveLocationIdFromContext(businessId, req, db);

    if (isStaff) {
      if (!resolvedId || !allowedLocationIds.includes(Number(resolvedId))) {
        // Fallback to first authorized staff location if default wasn't assigned to this staff member
        resolvedId = allowedLocationIds[0];
      }
    }

    const matched = authorizedLocations.find((l) => Number(l.id) === Number(resolvedId))
      || (await getDefaultLocationForBusiness(businessId, db));

    if (!matched) {
      return res.status(400).json({
        success: false,
        message: 'No location is configured for this business.',
      });
    }

    req.locationScope = 'single';
    req.locationId = Number(matched.id);
    req.location = matched;
    return next();
  } catch (error) {
    console.error('requireLocationId error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to validate location.',
    });
  }
}

module.exports = { requireLocationId };
