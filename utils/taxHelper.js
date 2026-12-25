const db = require('../config/db');
const {
  parseLocationIds,
  buildDefaultOverrideJoinSql,
  getDefaultLocationForBusiness,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
} = require('./locationValidator');

const ACTIVE_TAX_GROUP_KEY = 'active_tax_group_id';
const PRODUCT_BASED_TAX_ENABLED_KEY = 'product_based_tax_enabled';
const TAX_OVERRIDE_COLS = ['percentage', 'status'];
const TAX_GROUP_OVERRIDE_COLS = ['status', 'is_default'];

function parseBoolSettingFlag(raw, fallback = false) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'boolean') return raw;
  if (typeof raw === 'number') return raw !== 0;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return fallback;
  if (['true', '1', 'yes', 'on', 'enabled', 'enable'].includes(s)) return true;
  if (['false', '0', 'no', 'off', 'disabled', 'disable'].includes(s)) return false;
  return fallback;
}

function deriveLocationTaxMode({
  activeTaxGroup = null,
  activeTaxGroupId = null,
  productBasedTaxAllowed = false,
  productBasedTaxEnabled = false,
} = {}) {
  const hasGroup = Boolean(
    activeTaxGroup ||
      (activeTaxGroupId !== null && activeTaxGroupId !== undefined && Number(activeTaxGroupId) > 0)
  );
  const pTaxOn = Boolean(productBasedTaxAllowed && productBasedTaxEnabled);
  if (hasGroup && pTaxOn) return 'tax_group_with_product_tax';
  if (!hasGroup && pTaxOn) return 'overall_tax_with_product_tax';
  if (hasGroup) return 'tax_group_only';
  return 'overall_tax_only';
}

async function resolveTaxLocationId(runner, businessId, locationId = null) {
  if (locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
    return Number(locationId);
  }
  const defLoc = await getDefaultLocationForBusiness(businessId, runner);
  return defLoc ? Number(defLoc.id) : null;
}

function round2(value) {
  const num = Number(value) || 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function roundPct(value) {
  const num = Number(value) || 0;
  return Math.round((num + Number.EPSILON) * 10000) / 10000;
}

function parseJsonField(raw, fallback = null) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_) {
      return fallback;
    }
  }
  return fallback;
}

function normalizeTaxRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    tax_id: Number(row.id),
    business_id: row.business_id != null ? String(row.business_id) : null,
    name: String(row.name || '').trim(),
    percentage: roundPct(row.percentage),
    status: row.status || 'Active',
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

/**
 * Queries all (or active) individual taxes for a business (shared at business level).
 */
async function fetchTaxesForBusiness(
  runner = db,
  businessId,
  { activeOnly = false, locationId = null, allowedLocationIds = null } = {}
) {
  const bId = String(businessId || '').trim();
  if (!bId) return [];
  const singleLocId = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const ovJoin = singleLocId
    ? {
        joinSql: 'LEFT JOIN tax_locations tl_ov ON tl_ov.tax_id = t.id AND tl_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('tax_locations', 'tax_id', 't', 'tl_ov', { allowedLocationIds });
  const params = [...ovJoin.params, bId];
  let sql = `SELECT t.id, t.business_id, t.name,
                    COALESCE(tl_ov.percentage, 0.0000) AS percentage,
                    COALESCE(tl_ov.status, 'Active') AS status,
                    t.created_at,
                    COALESCE(tl_ov.updated_at, t.updated_at) AS updated_at
               FROM taxes t
               ${ovJoin.joinSql}
              WHERE t.business_id = ?`;
  if (activeOnly) {
    sql += " AND COALESCE(tl_ov.status, 'Active') = 'Active'";
  }
  sql += ' ORDER BY t.id ASC';
  const [rows] = await runner.execute(sql, params);
  return rows.map((r) => normalizeTaxRow(r));
}

/**
 * Queries tax groups with their ordered individual taxes for a business, optionally filtered by location(s).
 */
async function fetchTaxGroupsForBusiness(runner = db, businessId, { activeOnly = false, locationId = null, allowedLocationIds = null } = {}) {
  const bId = String(businessId || '').trim();
  if (!bId) return [];
  const singleLocId = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const grpOvJoin = singleLocId
    ? {
        joinSql: 'INNER JOIN tax_group_locations tgl_ov ON tgl_ov.tax_group_id = g.id AND tgl_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('tax_group_locations', 'tax_group_id', 'g', 'tgl_ov', { allowedLocationIds });
  const params = [...grpOvJoin.params, bId];
  let sql = `SELECT g.id, g.business_id, g.name, g.description,
                    COALESCE(tgl_ov.status, 'Active') AS status,
                    COALESCE(tgl_ov.is_default, 0) AS is_default,
                    g.created_at, COALESCE(tgl_ov.updated_at, g.updated_at) AS updated_at
               FROM tax_groups g
               ${grpOvJoin.joinSql}
              WHERE g.business_id = ?`;
  if (activeOnly) {
    sql += " AND COALESCE(tgl_ov.status, 'Active') = 'Active'";
  }
  if (!singleLocId && Array.isArray(allowedLocationIds)) {
    const cleanAllowed = parseLocationIds(allowedLocationIds);
    if (cleanAllowed.length === 0) return [];
    sql += ` AND EXISTS (SELECT 1 FROM tax_group_locations tgl WHERE tgl.tax_group_id = g.id AND tgl.location_id IN (${cleanAllowed.map(() => '?').join(', ')}))`;
    params.push(...cleanAllowed);
  }
  sql += ' ORDER BY g.id ASC';
  const [groupRows] = await runner.execute(sql, params);
  if (groupRows.length === 0) return [];

  const groupIds = groupRows.map((g) => Number(g.id));
  const placeholders = groupIds.map(() => '?').join(',');
  const taxOvJoin = singleLocId
    ? {
        joinSql: 'LEFT JOIN tax_locations tl_ov ON tl_ov.tax_id = t.id AND tl_ov.location_id = ?',
        params: [singleLocId],
      }
    : buildDefaultOverrideJoinSql('tax_locations', 'tax_id', 't', 'tl_ov', { allowedLocationIds });
  const taxStatusClause = activeOnly ? " AND COALESCE(tl_ov.status, 'Active') = 'Active'" : '';

  const [itemRows] = await runner.execute(
    `SELECT tgt.tax_group_id, tgt.display_order,
            t.id, t.business_id, t.name,
            COALESCE(tl_ov.percentage, 0.0000) AS percentage,
            COALESCE(tl_ov.status, 'Active') AS status
       FROM tax_group_taxes tgt
       JOIN taxes t ON t.id = tgt.tax_id
       ${taxOvJoin.joinSql}
      WHERE tgt.tax_group_id IN (${placeholders})
        AND t.business_id = ?${taxStatusClause}
      ORDER BY tgt.tax_group_id ASC, tgt.display_order ASC, tgt.id ASC`,
    [...taxOvJoin.params, ...groupIds, bId]
  );

  const itemsByGroup = new Map();
  for (const r of itemRows) {
    const gid = Number(r.tax_group_id);
    if (!itemsByGroup.has(gid)) itemsByGroup.set(gid, []);
    itemsByGroup.get(gid).push({
      id: Number(r.id),
      tax_id: Number(r.id),
      name: String(r.name || '').trim(),
      percentage: roundPct(r.percentage),
      status: r.status || 'Active',
      display_order: Number(r.display_order || 0),
    });
  }

  const [groupLocMap, groupOvMap] = await Promise.all([
    hydrateLocationsMap('tax_group_locations', 'tax_group_id', groupIds, runner),
    hydrateLocationOverridesMap('tax_group_locations', 'tax_group_id', groupIds, TAX_GROUP_OVERRIDE_COLS, runner),
  ]);

  return groupRows.map((g) => {
    const taxes = itemsByGroup.get(Number(g.id)) || [];
    const totalPercentage = roundPct(
      taxes.reduce((sum, t) => sum + (Number(t.percentage) || 0), 0)
    );
    const locs = groupLocMap.get(Number(g.id)) || [];
    return {
      id: Number(g.id),
      business_id: String(g.business_id),
      location_id: locs[0]?.id || null,
      location_ids: locs.map((l) => l.id),
      locations: locs,
      location_overrides: groupOvMap.get(Number(g.id)) || [],
      name: String(g.name || '').trim(),
      description: g.description != null ? String(g.description) : null,
      status: g.status || 'Active',
      is_default: Boolean(Number(g.is_default || 0)),
      total_percentage: totalPercentage,
      tax_ids: taxes.map((t) => t.id),
      taxes,
      created_at: g.created_at || null,
      updated_at: g.updated_at || null,
    };
  });
}

/**
 * Fetches default tax percentage configured in settings for the business location.
 */
async function getBusinessDefaultTaxPercentage(runner = db, businessId, locationId = null) {
  const bId = String(businessId || '').trim();
  if (!bId) return 0.0;
  try {
    const resolvedLocId = await resolveTaxLocationId(runner, bId, locationId);
    const sql = resolvedLocId
      ? `SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = 'tax_percentage' LIMIT 1`
      : `SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = 'tax_percentage' LIMIT 1`;
    const params = resolvedLocId ? [bId, resolvedLocId] : [bId];
    const [rows] = await runner.execute(sql, params);
    if (rows.length > 0) {
      const parsed = parseFloat(rows[0].setting_value);
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  } catch (_) {
    // fallback below
  }
  return 0.0;
}

/**
 * Validates that a candidate tax_group_id belongs to businessId (and locationId when given).
 */
async function resolveValidTaxGroupId(runner = db, businessId, rawTaxGroupId, locationId = null) {
  if (rawTaxGroupId === undefined || rawTaxGroupId === null || String(rawTaxGroupId).trim() === '') {
    return null;
  }
  const gid = parseInt(rawTaxGroupId, 10);
  if (!Number.isFinite(gid) || gid <= 0) {
    const err = new Error('Invalid tax_group_id.');
    err.status = 400;
    throw err;
  }
  const locIdNum = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  const sql = locIdNum
    ? `SELECT tg.id
         FROM tax_groups tg
        WHERE tg.id = ? AND tg.business_id = ?
          AND EXISTS (SELECT 1 FROM tax_group_locations tgl WHERE tgl.tax_group_id = tg.id AND tgl.location_id = ?)
        LIMIT 1`
    : 'SELECT id FROM tax_groups WHERE id = ? AND business_id = ? LIMIT 1';
  const params = locIdNum ? [gid, String(businessId).trim(), locIdNum] : [gid, String(businessId).trim()];
  const [rows] = await runner.execute(sql, params);
  if (rows.length === 0) {
    const err = new Error(
      locIdNum
        ? 'Selected Tax Group does not exist or is not assigned to this location.'
        : 'Selected Tax Group does not exist for this business.'
    );
    err.status = 400;
    throw err;
  }
  return gid;
}

/**
 * Reads the business/location-level Tax Configuration (active cart Tax Group + fallback rate).
 * When `overrideTaxGroupId` is provided:
 *   - explicit null/''/0 selects fallback mode (no Tax Group)
 *   - positive integer resolves that group (falling back gracefully if not found/inactive unless strict)
 */
async function getBusinessTaxConfig(runner = db, businessId, { overrideTaxGroupId = undefined, locationId = null } = {}) {
  const bId = String(businessId || '').trim();
  if (!bId) {
    return {
      fallbackTaxPercentage: 0.0,
      activeTaxGroupId: null,
      activeTaxGroup: null,
      effectiveTaxPercentage: 0.0,
    };
  }

  let fallbackTaxPercentage = 0.0;
  let storedGroupId = null;
  const resolvedLocId = await resolveTaxLocationId(runner, bId, locationId);

  try {
    const sql = resolvedLocId
      ? `SELECT setting_key, setting_value
           FROM settings
          WHERE business_id = ? AND location_id = ? AND setting_key IN ('tax_percentage', ?)`
      : `SELECT setting_key, setting_value
           FROM settings
          WHERE business_id = ? AND setting_key IN ('tax_percentage', ?)`;
    const params = resolvedLocId ? [bId, resolvedLocId, ACTIVE_TAX_GROUP_KEY] : [bId, ACTIVE_TAX_GROUP_KEY];
    const [rows] = await runner.execute(sql, params);
    for (const r of rows) {
      if (r.setting_key === 'tax_percentage') {
        const parsed = parseFloat(r.setting_value);
        if (Number.isFinite(parsed) && parsed >= 0) fallbackTaxPercentage = parsed;
      } else if (r.setting_key === ACTIVE_TAX_GROUP_KEY) {
        const gid = parseInt(r.setting_value, 10);
        if (Number.isFinite(gid) && gid > 0) storedGroupId = gid;
      }
    }
  } catch (_) {}

  let targetGroupId = storedGroupId;
  if (overrideTaxGroupId !== undefined) {
    if (overrideTaxGroupId === null || String(overrideTaxGroupId).trim() === '' || Number(overrideTaxGroupId) === 0) {
      targetGroupId = null;
    } else {
      const parsedOverride = parseInt(overrideTaxGroupId, 10);
      if (Number.isFinite(parsedOverride) && parsedOverride > 0) {
        targetGroupId = parsedOverride;
      }
    }
  }

  let activeTaxGroup = null;
  if (targetGroupId) {
    const activeGroups = await fetchTaxGroupsForBusiness(runner, bId, {
      activeOnly: true,
      locationId: resolvedLocId,
    });
    const found = activeGroups.find((g) => g.id === targetGroupId) || null;
    if (found && Array.isArray(found.taxes) && found.taxes.length > 0) {
      activeTaxGroup = found;
    } else if (overrideTaxGroupId !== undefined && storedGroupId) {
      const fallbackFound = activeGroups.find((g) => g.id === storedGroupId) || null;
      if (fallbackFound && Array.isArray(fallbackFound.taxes) && fallbackFound.taxes.length > 0) {
        activeTaxGroup = fallbackFound;
      }
    }
  }

  const effectiveTaxPercentage = activeTaxGroup
    ? roundPct(activeTaxGroup.total_percentage)
    : roundPct(fallbackTaxPercentage);

  return {
    fallbackTaxPercentage: roundPct(fallbackTaxPercentage),
    activeTaxGroupId: activeTaxGroup ? activeTaxGroup.id : null,
    activeTaxGroup,
    effectiveTaxPercentage,
  };
}

/**
 * Saves or clears the location-level active Tax Group in `settings`.
 */
async function setBusinessActiveTaxGroup(runner = db, businessId, rawTaxGroupId, locationId = null) {
  const bId = String(businessId || '').trim();
  if (!bId) {
    const err = new Error('Business ID is required.');
    err.status = 400;
    throw err;
  }
  const resolvedLocId = await resolveTaxLocationId(runner, bId, locationId);
  if (!resolvedLocId) {
    const err = new Error('Location ID is required.');
    err.status = 400;
    throw err;
  }
  const resolvedId = await resolveValidTaxGroupId(runner, bId, rawTaxGroupId, resolvedLocId);
  const valStr = resolvedId ? String(resolvedId) : '';
  await runner.execute(
    `INSERT INTO settings (setting_key, setting_value, business_id, location_id)
     VALUES (?, ?, ?, ?)
     ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value)`,
    [ACTIVE_TAX_GROUP_KEY, valStr, bId, resolvedLocId]
  );
  await runner.execute(
    `UPDATE tax_group_locations SET is_default = 0 WHERE business_id = ? AND location_id = ?`,
    [bId, resolvedLocId]
  );
  if (resolvedId) {
    await runner.execute(
      `UPDATE tax_group_locations SET is_default = 1 WHERE business_id = ? AND location_id = ? AND tax_group_id = ?`,
      [bId, resolvedLocId, resolvedId]
    );
  }
  return resolvedId;
}

/**
 * Checks whether Business + Location has Product-Based Tax permission enabled
 * (`locations.module_product_tax` AND `pos_modules.module_product_tax`).
 */
async function isProductTaxModuleAllowed(runner = db, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return false;
  try {
    const resolvedLocId = await resolveTaxLocationId(runner, cleanBiz, locationId);
    let superAdminAllowed = null;

    try {
      const [locRows] = resolvedLocId
        ? await runner.execute(
            'SELECT id, module_product_tax FROM locations WHERE business_id = ? AND id = ? LIMIT 1',
            [cleanBiz, resolvedLocId]
          )
        : await runner.execute(
            `SELECT l.id, l.module_product_tax
               FROM locations l
               LEFT JOIN businesses b ON b.business_id = l.business_id
              WHERE l.business_id = ?
              ORDER BY (l.id = b.default_location_id) DESC, l.is_default DESC, l.id ASC
              LIMIT 1`,
            [cleanBiz]
          );
      if (locRows.length > 0 && locRows[0].module_product_tax !== undefined) {
        superAdminAllowed = Number(locRows[0].module_product_tax) === 1;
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
          'SELECT module_product_tax FROM pos_modules WHERE business_id = ? AND location_id = ? LIMIT 1',
          [cleanBiz, resolvedLocId]
        );
        if (locPmRows.length > 0 && locPmRows[0].module_product_tax !== undefined) {
          return Number(locPmRows[0].module_product_tax) === 1;
        }
      }
      const [pmRows] = await runner.execute(
        'SELECT module_product_tax FROM pos_modules WHERE business_id = ? ORDER BY id ASC LIMIT 1',
        [cleanBiz]
      );
      if (pmRows.length > 0 && pmRows[0].module_product_tax !== undefined) {
        return Number(pmRows[0].module_product_tax) === 1;
      }
    } catch (err) {
      if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
        throw err;
      }
    }

    return false;
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) {
      return false;
    }
    throw err;
  }
}

/**
 * Turns OFF `settings.product_based_tax_enabled` for a business/location
 * whenever the Business Allowed permission (`module_product_tax`) is turned off.
 */
async function deactivateProductBasedTaxSetting(runner = db, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) return;
  const locNum = Number(locationId);
  const hasLoc = locationId !== null && locationId !== undefined && Number.isFinite(locNum) && locNum > 0;
  try {
    if (hasLoc) {
      await runner.execute(
        `UPDATE settings
            SET setting_value = 'false'
          WHERE business_id = ? AND location_id = ? AND setting_key = ?`,
        [cleanBiz, locNum, PRODUCT_BASED_TAX_ENABLED_KEY]
      );
    } else {
      await runner.execute(
        `UPDATE settings
            SET setting_value = 'false'
          WHERE business_id = ? AND setting_key = ?`,
        [cleanBiz, PRODUCT_BASED_TAX_ENABLED_KEY]
      );
    }
  } catch (err) {
    if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
      throw err;
    }
  }
}

/**
 * Reads business permission + location `settings.product_based_tax_enabled`.
 */
async function getProductTaxFeatureState(runner = db, businessId, locationId = null) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!runner || !cleanBiz) {
    return {
      product_based_tax_allowed: false,
      product_based_tax_enabled: false,
      raw_setting_enabled: false,
    };
  }
  const allowed = await isProductTaxModuleAllowed(runner, cleanBiz, locationId);
  let rawSettingEnabled = false;
  try {
    const resolvedLocId = await resolveTaxLocationId(runner, cleanBiz, locationId);
    const sql = resolvedLocId
      ? `SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = ? LIMIT 1`
      : `SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = ? LIMIT 1`;
    const params = resolvedLocId
      ? [cleanBiz, resolvedLocId, PRODUCT_BASED_TAX_ENABLED_KEY]
      : [cleanBiz, PRODUCT_BASED_TAX_ENABLED_KEY];
    const [rows] = await runner.execute(sql, params);
    if (rows.length > 0) {
      rawSettingEnabled = parseBoolSettingFlag(rows[0].setting_value, false);
    }
  } catch (err) {
    if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
      throw err;
    }
  }
  return {
    product_based_tax_allowed: allowed,
    product_based_tax_enabled: Boolean(allowed && rawSettingEnabled),
    raw_setting_enabled: rawSettingEnabled,
  };
}

/**
 * Hydrates per-product Product-Based Tax configurations from `product_locations`
 * for the given `productIds` at `locationId`.
 */
async function resolveProductsTaxMap(runner = db, businessId, locationId = null, productIds = []) {
  const map = new Map();
  const cleanBiz = businessId ? String(businessId).trim() : '';
  const ids = Array.from(
    new Set(
      (Array.isArray(productIds) ? productIds : [])
        .map((x) => parseInt(x, 10))
        .filter((x) => Number.isFinite(x) && x > 0)
    )
  );
  if (!runner || !cleanBiz || ids.length === 0) return map;

  const resolvedLocId = await resolveTaxLocationId(runner, cleanBiz, locationId);
  if (!resolvedLocId) return map;

  let rows = [];
  try {
    const placeholders = ids.map(() => '?').join(', ');
    const [resRows] = await runner.execute(
      `SELECT pl.product_id,
              COALESCE(pl.product_tax_enabled, 0) AS product_tax_enabled,
              pl.product_tax_type,
              pl.product_tax_id,
              pl.product_tax_group_id,
              pl.product_tax_name,
              pl.product_tax_percentage
         FROM product_locations pl
        WHERE pl.business_id = ?
          AND pl.location_id = ?
          AND pl.product_id IN (${placeholders})`,
      [cleanBiz, resolvedLocId, ...ids]
    );
    rows = resRows;
  } catch (err) {
    if (err && (err.code === 'ER_NO_SUCH_TABLE' || err.code === 'ER_BAD_FIELD_ERROR')) {
      return map;
    }
    throw err;
  }

  const enabledRows = rows.filter((r) => Number(r.product_tax_enabled) === 1);
  if (enabledRows.length === 0) {
    for (const r of rows) {
      map.set(Number(r.product_id), {
        product_id: Number(r.product_id),
        product_tax_enabled: false,
        product_tax_type: null,
        product_tax_id: null,
        product_tax_group_id: null,
        product_tax_name: null,
        product_tax_percentage: null,
        resolved_components: [],
      });
    }
    return map;
  }

  const needsIndividualTax = enabledRows.some(
    (r) => String(r.product_tax_type || '').toLowerCase() === 'tax' || (r.product_tax_id && Number(r.product_tax_id) > 0)
  );
  const needsTaxGroup = enabledRows.some(
    (r) => String(r.product_tax_type || '').toLowerCase() === 'tax_group' || (r.product_tax_group_id && Number(r.product_tax_group_id) > 0)
  );

  const [taxList, groupList] = await Promise.all([
    needsIndividualTax ? fetchTaxesForBusiness(runner, cleanBiz, { activeOnly: true, locationId: resolvedLocId }) : Promise.resolve([]),
    needsTaxGroup ? fetchTaxGroupsForBusiness(runner, cleanBiz, { activeOnly: true, locationId: resolvedLocId }) : Promise.resolve([]),
  ]);
  const taxById = new Map(taxList.map((t) => [Number(t.id), t]));
  const groupById = new Map(groupList.map((g) => [Number(g.id), g]));

  for (const r of rows) {
    const pid = Number(r.product_id);
    const enabled = Number(r.product_tax_enabled) === 1;
    if (!enabled) {
      map.set(pid, {
        product_id: pid,
        product_tax_enabled: false,
        product_tax_type: null,
        product_tax_id: null,
        product_tax_group_id: null,
        product_tax_name: null,
        product_tax_percentage: null,
        resolved_components: [],
      });
      continue;
    }

    const rawType = String(r.product_tax_type || 'custom').trim() || 'custom';
    const typeLower = rawType.toLowerCase();
    const tid = r.product_tax_id != null && Number(r.product_tax_id) > 0 ? Number(r.product_tax_id) : null;
    const gid = r.product_tax_group_id != null && Number(r.product_tax_group_id) > 0 ? Number(r.product_tax_group_id) : null;
    const explicitPct = r.product_tax_percentage != null && Number.isFinite(Number(r.product_tax_percentage))
      ? roundPct(Math.max(0, Number(r.product_tax_percentage)))
      : null;
    const explicitName = r.product_tax_name != null && String(r.product_tax_name).trim() !== ''
      ? String(r.product_tax_name).trim()
      : null;

    let components = [];
    let effectivePct = explicitPct ?? 0;
    let effectiveName = explicitName || (rawType !== 'custom' && rawType !== 'tax' && rawType !== 'tax_group' ? rawType : 'Product Tax');
    let resolvedGroup = null;

    if (typeLower === 'tax_group' && gid && groupById.has(gid)) {
      const grp = groupById.get(gid);
      resolvedGroup = grp;
      effectiveName = grp.name || explicitName || 'Tax Group';
      const grpTaxes = Array.isArray(grp.taxes) ? grp.taxes.filter((t) => String(t.status || 'Active').toLowerCase() !== 'inactive') : [];
      components = grpTaxes.map((t) => ({
        tax_id: t.id ? Number(t.id) : null,
        name: String(t.name || 'Tax').trim(),
        percentage: roundPct(Math.max(0, Number(t.percentage) || 0)),
        is_default: false,
        tax_source: 'product_wise',
        product_tax_type: 'tax_group',
        tax_group_id: grp.id,
        tax_group_name: grp.name,
      }));
      if (components.length === 0) {
        components = [
          {
            tax_id: null,
            name: effectiveName,
            percentage: 0,
            is_default: false,
            tax_source: 'product_wise',
            product_tax_type: 'tax_group',
            tax_group_id: grp.id,
            tax_group_name: grp.name,
          },
        ];
      }
      effectivePct = roundPct(components.reduce((s, c) => s + c.percentage, 0));
    } else if (typeLower === 'tax' && tid && taxById.has(tid)) {
      const tx = taxById.get(tid);
      const pct = explicitPct != null ? explicitPct : roundPct(Math.max(0, Number(tx.percentage) || 0));
      effectiveName = tx.name || explicitName || 'Product Tax';
      effectivePct = pct;
      components = [
        {
          tax_id: Number(tx.id),
          name: effectiveName,
          percentage: pct,
          is_default: false,
          tax_source: 'product_wise',
          product_tax_type: 'tax',
        },
      ];
    } else {
      const pct = explicitPct ?? 0;
      effectivePct = pct;
      if (!explicitName && pct === 0 && typeLower === 'custom') {
        effectiveName = 'Exempt (0%)';
      }
      components = [
        {
          tax_id: null,
          name: effectiveName,
          percentage: pct,
          is_default: false,
          tax_source: 'product_wise',
          product_tax_type: rawType,
        },
      ];
    }

    map.set(pid, {
      product_id: pid,
      product_tax_enabled: true,
      product_tax_type: rawType,
      product_tax_id: tid,
      product_tax_group_id: gid,
      product_tax_name: effectiveName,
      product_tax_percentage: effectivePct,
      resolved_tax_group: resolvedGroup,
      resolved_components: components,
    });
  }

  return map;
}

/**
 * Enriches an array of cart/order items with Product-Based Tax config when the
 * location's `product_based_tax_enabled` flag (and business permission) is active.
 * Optionally preserves `product_wise` tax snapshots on previously saved order_items.
 */
async function enrichItemsWithProductTax(
  runner = db,
  businessId,
  locationId = null,
  items = [],
  { existingItemSnapshotsByKey = null, featureState = null } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const state = featureState || (await getProductTaxFeatureState(runner, businessId, locationId));

  const productIdsToFetch = [];
  for (const it of list) {
    if (!it) continue;
    const pid = parseInt(it.product_id, 10);
    if (Number.isFinite(pid) && pid > 0) {
      productIdsToFetch.push(pid);
    }
  }

  const taxMap =
    state.product_based_tax_enabled && productIdsToFetch.length > 0
      ? await resolveProductsTaxMap(runner, businessId, locationId, productIdsToFetch)
      : new Map();

  const enriched = list.map((it) => {
    if (!it || typeof it !== 'object') return it;
    const orderItemId = it.order_item_id ?? it.id;
    const existingSnapRaw =
      existingItemSnapshotsByKey && orderItemId != null
        ? existingItemSnapshotsByKey.get(Number(orderItemId))
        : null;
    const existingSnap = parseJsonField(existingSnapRaw ?? it.tax_breakdown, null);

    // If an already-placed item carries an immutable product_wise snapshot (e.g. open Dine-In order),
    // preserve that snapshot even if Admin later edited product settings.
    if (existingSnap && existingSnap.source === 'product_wise' && existingSnap.product_tax_enabled) {
      const snapTaxes = Array.isArray(existingSnap.taxes) ? existingSnap.taxes : [];
      return {
        ...it,
        product_tax_enabled: true,
        product_tax_type: existingSnap.product_tax_type || 'custom',
        product_tax_id: existingSnap.product_tax_id ?? null,
        product_tax_group_id: existingSnap.product_tax_group_id ?? null,
        product_tax_name: existingSnap.product_tax_name || null,
        product_tax_percentage:
          existingSnap.product_tax_percentage != null
            ? roundPct(Number(existingSnap.product_tax_percentage) || 0)
            : roundPct(snapTaxes.reduce((s, c) => s + (Number(c.percentage) || 0), 0)),
        product_tax_components: snapTaxes.map((c) => ({
          tax_id: c.tax_id ?? null,
          name: c.name || 'Tax',
          percentage: roundPct(Number(c.percentage) || 0),
          tax_source: 'product_wise',
          ...(c.product_tax_type ? { product_tax_type: c.product_tax_type } : {}),
          ...(c.tax_group_id ? { tax_group_id: c.tax_group_id } : {}),
          ...(c.tax_group_name ? { tax_group_name: c.tax_group_name } : {}),
        })),
      };
    }

    if (!state.product_based_tax_enabled) {
      return {
        ...it,
        product_tax_enabled: false,
      };
    }

    const pid = parseInt(it.product_id, 10);
    const prof = Number.isFinite(pid) && pid > 0 ? taxMap.get(pid) : null;
    if (!prof || !prof.product_tax_enabled) {
      return {
        ...it,
        product_tax_enabled: false,
      };
    }

    return {
      ...it,
      product_tax_enabled: true,
      product_tax_type: prof.product_tax_type,
      product_tax_id: prof.product_tax_id,
      product_tax_group_id: prof.product_tax_group_id,
      product_tax_name: prof.product_tax_name,
      product_tax_percentage: prof.product_tax_percentage,
      product_tax_components: prof.resolved_components,
    };
  });

  return {
    featureState: state,
    items: enriched,
  };
}

function formatProductTaxFields(p = {}) {
  const enabled = parseBoolSettingFlag(p?.product_tax_enabled, false);
  if (!enabled) {
    return {
      product_tax_enabled: false,
      product_tax_type: null,
      product_tax_id: null,
      product_tax_group_id: null,
      product_tax_name: null,
      product_tax_percentage: null,
    };
  }
  const tid = p?.product_tax_id != null && Number(p.product_tax_id) > 0 ? Number(p.product_tax_id) : null;
  const gid = p?.product_tax_group_id != null && Number(p.product_tax_group_id) > 0 ? Number(p.product_tax_group_id) : null;
  const pct =
    p?.product_tax_percentage != null && Number.isFinite(Number(p.product_tax_percentage))
      ? roundPct(Math.max(0, Number(p.product_tax_percentage)))
      : 0;
  return {
    product_tax_enabled: true,
    product_tax_type: p?.product_tax_type
      ? String(p.product_tax_type).trim()
      : gid
        ? 'tax_group'
        : tid
          ? 'tax'
          : 'custom',
    product_tax_id: tid,
    product_tax_group_id: gid,
    product_tax_name: p?.product_tax_name ? String(p.product_tax_name).trim() : null,
    product_tax_percentage: pct,
  };
}

async function parseAndValidateProductTaxInput(
  input = {},
  baseRow = {},
  {
    businessId = null,
    locationId = null,
    runner = db,
    enforceModuleAllowed = true,
  } = {}
) {
  const hasKey = (k) => Object.prototype.hasOwnProperty.call(input || {}, k);
  const hasAny =
    hasKey('product_tax_enabled') ||
    hasKey('product_tax_type') ||
    hasKey('product_tax_id') ||
    hasKey('product_tax_group_id') ||
    hasKey('product_tax_name') ||
    hasKey('product_tax_percentage');

  if (!hasAny) {
    const baseFormatted = formatProductTaxFields(baseRow);
    return {
      ok: true,
      values: {
        product_tax_enabled: baseFormatted.product_tax_enabled ? 1 : 0,
        product_tax_type: baseFormatted.product_tax_type,
        product_tax_id: baseFormatted.product_tax_id,
        product_tax_group_id: baseFormatted.product_tax_group_id,
        product_tax_name: baseFormatted.product_tax_name,
        product_tax_percentage: baseFormatted.product_tax_percentage,
      },
    };
  }

  const nextEnabled = hasKey('product_tax_enabled')
    ? parseBoolSettingFlag(input.product_tax_enabled, false)
    : parseBoolSettingFlag(baseRow?.product_tax_enabled, false);

  if (!nextEnabled) {
    return {
      ok: true,
      values: {
        product_tax_enabled: 0,
        product_tax_type: null,
        product_tax_id: null,
        product_tax_group_id: null,
        product_tax_name: null,
        product_tax_percentage: null,
      },
    };
  }

  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (enforceModuleAllowed && cleanBiz) {
    const allowed = await isProductTaxModuleAllowed(runner, cleanBiz, locationId);
    if (!allowed) {
      return {
        ok: false,
        statusCode: 403,
        message: 'Product-Based Tax is not enabled for this business/location.',
      };
    }
  }

  const rawTid = hasKey('product_tax_id') ? input.product_tax_id : baseRow?.product_tax_id;
  const rawGid = hasKey('product_tax_group_id') ? input.product_tax_group_id : baseRow?.product_tax_group_id;
  const parsedTid =
    rawTid !== undefined && rawTid !== null && String(rawTid).trim() !== '' && Number(rawTid) > 0
      ? parseInt(rawTid, 10)
      : null;
  const parsedGid =
    rawGid !== undefined && rawGid !== null && String(rawGid).trim() !== '' && Number(rawGid) > 0
      ? parseInt(rawGid, 10)
      : null;

  let rawType = hasKey('product_tax_type')
    ? (input.product_tax_type != null ? String(input.product_tax_type).trim() : '')
    : (baseRow?.product_tax_type ? String(baseRow.product_tax_type).trim() : '');
  if (!rawType) {
    rawType = parsedGid ? 'tax_group' : parsedTid ? 'tax' : 'custom';
  }
  const typeLower = rawType.toLowerCase();

  if (typeLower === 'tax') {
    if (!parsedTid) {
      return { ok: false, statusCode: 400, message: 'Select an individual Tax for Product-Based Tax.' };
    }
    const taxes = cleanBiz
      ? await fetchTaxesForBusiness(runner, cleanBiz, { activeOnly: false, locationId })
      : [];
    const matchedTax = taxes.find((t) => Number(t.id) === parsedTid) || null;
    if (cleanBiz && !matchedTax) {
      return { ok: false, statusCode: 400, message: 'Selected product tax does not exist for this business/location.' };
    }
    const pct = matchedTax
      ? roundPct(Math.max(0, Number(matchedTax.percentage) || 0))
      : roundPct(Math.max(0, Number(hasKey('product_tax_percentage') ? input.product_tax_percentage : baseRow?.product_tax_percentage) || 0));
    const nm = matchedTax
      ? String(matchedTax.name || 'Tax').trim().slice(0, 100)
      : String((hasKey('product_tax_name') ? input.product_tax_name : baseRow?.product_tax_name) || 'Tax').trim().slice(0, 100);
    return {
      ok: true,
      values: {
        product_tax_enabled: 1,
        product_tax_type: 'tax',
        product_tax_id: parsedTid,
        product_tax_group_id: null,
        product_tax_name: nm,
        product_tax_percentage: pct,
      },
    };
  }

  if (typeLower === 'tax_group') {
    if (!parsedGid) {
      return { ok: false, statusCode: 400, message: 'Select a Tax Group for Product-Based Tax.' };
    }
    if (cleanBiz) {
      try {
        await resolveValidTaxGroupId(runner, cleanBiz, parsedGid, locationId);
      } catch (err) {
        return { ok: false, statusCode: err.status || 400, message: err.message };
      }
    }
    const groups = cleanBiz
      ? await fetchTaxGroupsForBusiness(runner, cleanBiz, { activeOnly: false, locationId })
      : [];
    const matchedGroup = groups.find((g) => Number(g.id) === parsedGid) || null;
    if (cleanBiz && !matchedGroup) {
      return { ok: false, statusCode: 400, message: 'Selected product tax group does not exist for this business/location.' };
    }
    const pct = matchedGroup
      ? roundPct(Math.max(0, Number(matchedGroup.total_percentage) || 0))
      : roundPct(Math.max(0, Number(hasKey('product_tax_percentage') ? input.product_tax_percentage : baseRow?.product_tax_percentage) || 0));
    const nm = matchedGroup
      ? String(matchedGroup.name || 'Tax Group').trim().slice(0, 100)
      : String((hasKey('product_tax_name') ? input.product_tax_name : baseRow?.product_tax_name) || 'Tax Group').trim().slice(0, 100);
    return {
      ok: true,
      values: {
        product_tax_enabled: 1,
        product_tax_type: 'tax_group',
        product_tax_id: null,
        product_tax_group_id: parsedGid,
        product_tax_name: nm,
        product_tax_percentage: pct,
      },
    };
  }

  const rawPctInput = hasKey('product_tax_percentage') ? input.product_tax_percentage : baseRow?.product_tax_percentage;
  if (rawPctInput === undefined || rawPctInput === null || String(rawPctInput).trim() === '') {
    return { ok: false, statusCode: 400, message: 'Product tax percentage is required when Product-Based Tax is enabled.' };
  }
  const pctNum = Number(rawPctInput);
  if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
    return { ok: false, statusCode: 400, message: 'Product tax percentage must be between 0 and 100.' };
  }
  const pct = roundPct(pctNum);
  const rawNameInput = hasKey('product_tax_name') ? input.product_tax_name : baseRow?.product_tax_name;
  let taxName = rawNameInput != null ? String(rawNameInput).trim() : '';
  if (!taxName) {
    taxName =
      typeLower !== 'custom' && rawType
        ? rawType
        : pct === 0
          ? 'Exempt (0%)'
          : 'Custom Tax';
  }
  return {
    ok: true,
    values: {
      product_tax_enabled: 1,
      product_tax_type: rawType.slice(0, 50) || 'custom',
      product_tax_id: null,
      product_tax_group_id: null,
      product_tax_name: taxName.slice(0, 100),
      product_tax_percentage: pct,
    },
  };
}

/**
 * Keeps cached `product_locations.product_tax_*` columns in sync when an individual Tax
 * or Tax Group is updated or deleted, and returns impacted `(product_id, location_id)` pairs.
 */
async function syncLinkedProductsForTaxChange(
  runner = db,
  businessId,
  { taxId = null, taxGroupId = null, deleted = false, locationIds = null } = {}
) {
  const cleanBiz = businessId ? String(businessId).trim() : '';
  if (!cleanBiz) return [];
  const locFilter = Array.isArray(locationIds) && locationIds.length > 0 ? parseLocationIds(locationIds) : null;
  const affected = [];

  try {
    if (taxId && Number(taxId) > 0) {
      const tid = Number(taxId);
      const locCond = locFilter && locFilter.length > 0 ? ` AND location_id IN (${locFilter.map(() => '?').join(', ')})` : '';
      const params = locFilter && locFilter.length > 0 ? [cleanBiz, tid, ...locFilter] : [cleanBiz, tid];
      const [rows] = await runner.execute(
        `SELECT DISTINCT product_id, location_id FROM product_locations WHERE business_id = ? AND product_tax_enabled = 1 AND product_tax_id = ?${locCond}`,
        params
      );
      for (const r of rows) affected.push({ product_id: Number(r.product_id), location_id: Number(r.location_id) });

      if (deleted) {
        await runner.execute(
          `UPDATE product_locations
              SET product_tax_enabled = 0, product_tax_type = NULL, product_tax_id = NULL,
                  product_tax_group_id = NULL, product_tax_name = NULL, product_tax_percentage = NULL
            WHERE business_id = ? AND product_tax_id = ?${locCond}`,
          params
        );
      } else if (rows.length > 0) {
        const distinctLocIds = Array.from(new Set(rows.map((r) => Number(r.location_id)).filter((l) => l > 0)));
        for (const lid of distinctLocIds) {
          const taxes = await fetchTaxesForBusiness(runner, cleanBiz, { activeOnly: false, locationId: lid });
          const taxObj = taxes.find((t) => Number(t.id) === tid);
          if (taxObj) {
            await runner.execute(
              `UPDATE product_locations
                  SET product_tax_name = ?, product_tax_percentage = ?
                WHERE business_id = ? AND location_id = ? AND product_tax_enabled = 1 AND product_tax_id = ?`,
              [
                String(taxObj.name || 'Tax').trim().slice(0, 100),
                roundPct(Math.max(0, Number(taxObj.percentage) || 0)),
                cleanBiz,
                lid,
                tid,
              ]
            );
          }
        }
      }

      // Also sync products linked to Tax Groups that contain this taxId
      const [tgRows] = await runner.execute(
        `SELECT DISTINCT tg.id
           FROM tax_groups tg
           INNER JOIN tax_group_taxes tgt ON tgt.tax_group_id = tg.id
          WHERE tg.business_id = ? AND tgt.tax_id = ?`,
        [cleanBiz, tid]
      );
      for (const tg of tgRows) {
        const subAffected = await syncLinkedProductsForTaxChange(runner, cleanBiz, {
          taxGroupId: Number(tg.id),
          deleted: false,
          locationIds: locFilter,
        });
        affected.push(...subAffected);
      }
    }

    if (taxGroupId && Number(taxGroupId) > 0) {
      const gid = Number(taxGroupId);
      const locCond = locFilter && locFilter.length > 0 ? ` AND location_id IN (${locFilter.map(() => '?').join(', ')})` : '';
      const params = locFilter && locFilter.length > 0 ? [cleanBiz, gid, ...locFilter] : [cleanBiz, gid];
      const [rows] = await runner.execute(
        `SELECT DISTINCT product_id, location_id FROM product_locations WHERE business_id = ? AND product_tax_enabled = 1 AND product_tax_group_id = ?${locCond}`,
        params
      );
      for (const r of rows) affected.push({ product_id: Number(r.product_id), location_id: Number(r.location_id) });

      if (deleted) {
        await runner.execute(
          `UPDATE product_locations
              SET product_tax_enabled = 0, product_tax_type = NULL, product_tax_id = NULL,
                  product_tax_group_id = NULL, product_tax_name = NULL, product_tax_percentage = NULL
            WHERE business_id = ? AND product_tax_group_id = ?${locCond}`,
          params
        );
      } else if (rows.length > 0) {
        const distinctLocIds = Array.from(new Set(rows.map((r) => Number(r.location_id))));
        for (const lid of distinctLocIds) {
          const groups = await fetchTaxGroupsForBusiness(runner, cleanBiz, { activeOnly: false, locationId: lid });
          const grp = groups.find((g) => Number(g.id) === gid);
          if (grp) {
            await runner.execute(
              `UPDATE product_locations
                  SET product_tax_name = ?, product_tax_percentage = ?
                WHERE business_id = ? AND location_id = ? AND product_tax_enabled = 1 AND product_tax_group_id = ?`,
              [
                String(grp.name || 'Tax Group').trim().slice(0, 100),
                roundPct(Math.max(0, Number(grp.total_percentage) || 0)),
                cleanBiz,
                lid,
                gid,
              ]
            );
          }
        }
      }
    }
  } catch (err) {
    if (!err || (err.code !== 'ER_NO_SUCH_TABLE' && err.code !== 'ER_BAD_FIELD_ERROR')) {
      console.warn('[TaxHelper] syncLinkedProductsForTaxChange warning:', err.message);
    }
  }

  return affected;
}

module.exports = {
  ACTIVE_TAX_GROUP_KEY,
  PRODUCT_BASED_TAX_ENABLED_KEY,
  TAX_OVERRIDE_COLS,
  TAX_GROUP_OVERRIDE_COLS,
  round2,
  roundPct,
  parseBoolSettingFlag,
  parseJsonField,
  normalizeTaxRow,
  fetchTaxesForBusiness,
  fetchTaxGroupsForBusiness,
  getBusinessDefaultTaxPercentage,
  resolveValidTaxGroupId,
  getBusinessTaxConfig,
  setBusinessActiveTaxGroup,
  deriveLocationTaxMode,
  isProductTaxModuleAllowed,
  deactivateProductBasedTaxSetting,
  getProductTaxFeatureState,
  resolveProductsTaxMap,
  enrichItemsWithProductTax,
  formatProductTaxFields,
  parseAndValidateProductTaxInput,
  syncLinkedProductsForTaxChange,
};
