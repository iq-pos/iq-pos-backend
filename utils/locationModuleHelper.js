const db = require('../config/db');

/**
 * Checks whether Business + Location has the Location & Maps module enabled
 * (`locations.module_location_map` AND `pos_modules.module_location_map`).
 * Defaults strictly to `false` when unset, missing, or disabled on either tier.
 */
async function isLocationMapModuleEnabled(runner = db, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return false;

  try {
    let resolvedLocId = locationId !== null && locationId !== undefined && locationId !== ''
      ? parseInt(locationId, 10)
      : null;
    if (!Number.isFinite(resolvedLocId) || resolvedLocId <= 0) {
      resolvedLocId = null;
    }

    let superAdminAllowed = null;
    try {
      const [locRows] = resolvedLocId
        ? await runner.execute(
            'SELECT id, module_location_map FROM locations WHERE business_id = ? AND id = ? LIMIT 1',
            [cleanBiz, resolvedLocId]
          )
        : await runner.execute(
            `SELECT l.id, l.module_location_map
               FROM locations l
               LEFT JOIN businesses b ON b.business_id = l.business_id
              WHERE l.business_id = ?
              ORDER BY (l.id = b.default_location_id) DESC, l.is_default DESC, l.id ASC
              LIMIT 1`,
            [cleanBiz]
          );
      if (locRows.length > 0 && locRows[0].module_location_map !== undefined) {
        resolvedLocId = Number(locRows[0].id) || resolvedLocId;
        superAdminAllowed = Number(locRows[0].module_location_map) === 1;
      }
    } catch (err) {
      if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
        throw err;
      }
    }

    if (superAdminAllowed !== true) return false;

    try {
      if (resolvedLocId && resolvedLocId > 0) {
        const [locPmRows] = await runner.execute(
          'SELECT module_location_map FROM pos_modules WHERE business_id = ? AND location_id = ? LIMIT 1',
          [cleanBiz, resolvedLocId]
        );
        if (locPmRows.length > 0 && locPmRows[0].module_location_map !== undefined) {
          return Number(locPmRows[0].module_location_map) === 1;
        }
      }
      const [pmRows] = await runner.execute(
        'SELECT module_location_map FROM pos_modules WHERE business_id = ? ORDER BY id ASC LIMIT 1',
        [cleanBiz]
      );
      if (pmRows.length > 0 && pmRows[0].module_location_map !== undefined) {
        return Number(pmRows[0].module_location_map) === 1;
      }
    } catch (err) {
      if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
        throw err;
      }
    }

    return false;
  } catch (err) {
    console.error('isLocationMapModuleEnabled lookup error:', err?.message || err);
    return false;
  }
}

module.exports = {
  isLocationMapModuleEnabled,
};
