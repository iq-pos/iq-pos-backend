const db = require('../config/db');
const {
  parseLocationIds,
  buildDefaultOverrideJoinSql,
  getDefaultLocationForBusiness,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
} = require('./locationValidator');

const ACTIVE_TAX_GROUP_KEY = 'active_tax_group_id';
const TAX_OVERRIDE_COLS = ['percentage', 'status'];
const TAX_GROUP_OVERRIDE_COLS = ['status', 'is_default'];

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
  if (!bId) return 5.0;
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
  return 5.0;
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
      fallbackTaxPercentage: 5.0,
      activeTaxGroupId: null,
      activeTaxGroup: null,
      effectiveTaxPercentage: 5.0,
    };
  }

  let fallbackTaxPercentage = 5.0;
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

module.exports = {
  ACTIVE_TAX_GROUP_KEY,
  TAX_OVERRIDE_COLS,
  TAX_GROUP_OVERRIDE_COLS,
  round2,
  roundPct,
  parseJsonField,
  normalizeTaxRow,
  fetchTaxesForBusiness,
  fetchTaxGroupsForBusiness,
  getBusinessDefaultTaxPercentage,
  resolveValidTaxGroupId,
  getBusinessTaxConfig,
  setBusinessActiveTaxGroup,
};
