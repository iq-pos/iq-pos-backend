const db = require('../config/db');

const LOCATION_SELECT_FIELDS = `
  id, business_id, location_code, name, email, phone, address,
  addr_line1, addr_line2, city, state, postal_code, country,
  latitude, longitude,
  timezone, is_default, status,
  expiration_date, renewal_date, renewal_status,
  module_dine_in, module_quick_sale, module_analytics_dashboard,
  module_printers, module_barcode, module_email_configuration,
  module_stock_management, module_smart_ordering, module_sales_commission,
  module_product_tax,
  created_at, updated_at
`;

const LOCATION_SELECT_FIELDS_L = `
  l.id, l.business_id, l.location_code, l.name, l.email, l.phone, l.address,
  l.addr_line1, l.addr_line2, l.city, l.state, l.postal_code, l.country,
  l.latitude, l.longitude,
  l.timezone, l.is_default, l.status,
  l.expiration_date, l.renewal_date, l.renewal_status,
  l.module_dine_in, l.module_quick_sale, l.module_analytics_dashboard,
  l.module_printers, l.module_barcode, l.module_email_configuration,
  l.module_stock_management, l.module_smart_ordering, l.module_sales_commission,
  l.module_product_tax,
  l.created_at, l.updated_at
`;

/**
 * Extract raw location identifier from headers, query, or body.
 */
function extractRawLocationId(req) {
  const candidates = [
    req.headers?.['x-location-id'],
    req.headers?.['location-id'],
    req.query?.location_id,
    req.query?.locationId,
    req.body?.location_id,
    req.body?.locationId,
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== null) {
      const trimmed = String(candidate).trim();
      if (trimmed !== '') return trimmed;
    }
  }
  return null;
}

function isAllLocationsToken(raw) {
  return String(raw || '').trim().toLowerCase() === 'all';
}

/**
 * Parse single or multi-value `location_ids` payloads into unique positive integer IDs.
 */
function parseLocationIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let arr = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        arr = Array.isArray(parsed) ? parsed : [];
      } catch (_) {
        arr = trimmed.split(',');
      }
    } else {
      arr = trimmed.split(',');
    }
  } else {
    arr = [raw];
  }

  const seen = new Set();
  const clean = [];
  for (const item of arr) {
    const num = parseInt(item, 10);
    if (Number.isFinite(num) && num > 0 && !seen.has(num)) {
      seen.add(num);
      clean.push(num);
    }
  }
  return clean;
}

/**
 * Fetch (or lazily ensure) the default location for `businessId`.
 */
async function getDefaultLocationForBusiness(businessId, runner = db) {
  const bizId = String(businessId || '').trim();
  if (!bizId) return null;

  const [rows] = await runner.execute(
    `SELECT ${LOCATION_SELECT_FIELDS}
       FROM locations
      WHERE business_id = ?
      ORDER BY is_default DESC, CASE WHEN status = 'Active' THEN 0 ELSE 1 END, id ASC
      LIMIT 1`,
    [bizId]
  );
  if (rows.length > 0) return rows[0];

  // Auto-seed default Main Location if a valid business (in businesses or users) lacks one
  let [bizRows] = await runner.execute(
    'SELECT business_id, email, phone, address, addr_line1, addr_line2, status FROM businesses WHERE business_id = ? LIMIT 1',
    [bizId]
  );
  if (bizRows.length === 0) {
    [bizRows] = await runner.execute(
      `SELECT u.business_id, u.email, u.phone, NULL AS address, NULL AS addr_line1, NULL AS addr_line2,
              COALESCE(
                (SELECT ul.status FROM user_locations ul WHERE ul.user_id = u.id ORDER BY ul.id ASC LIMIT 1),
                'Active'
              ) AS status
         FROM users u
        WHERE u.business_id = ?
        ORDER BY CASE WHEN u.role = 'Admin' THEN 0 ELSE 1 END, u.id ASC
        LIMIT 1`,
      [bizId]
    );
  }
  if (bizRows.length === 0) return null;

  const b = bizRows[0];
  const locStatus = String(b.status || 'Active') === 'Inactive' ? 'Inactive' : 'Active';
  try {
    const [ins] = await runner.execute(
      `INSERT INTO locations
         (business_id, location_code, name, email, phone, address, addr_line1, addr_line2, is_default, status)
       VALUES (?, 'MAIN', 'Main Location', ?, ?, ?, ?, ?, 1, ?)`,
      [bizId, b.email || null, b.phone || null, b.address || null, b.addr_line1 || null, b.addr_line2 || null, locStatus]
    );
    const newId = ins.insertId;
    await runner.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [newId, bizId]);
    const { seedDefaultSettingsForLocation } = require('../config/ensureSchema');
    await seedDefaultSettingsForLocation(bizId, newId, runner);
    const [created] = await runner.execute(`SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? LIMIT 1`, [newId]);
    return created[0] || null;
  } catch (_) {
    // Handle concurrent creation race cleanly
    const [retry] = await runner.execute(
      `SELECT ${LOCATION_SELECT_FIELDS}
         FROM locations
        WHERE business_id = ?
        ORDER BY is_default DESC, id ASC LIMIT 1`,
      [bizId]
    );
    return retry[0] || null;
  }
}

/**
 * Resolve all locations a user (or anonymous/POS/Smart Ordering request) may access.
 * - Admin / SuperAdmin / anonymous public caller: all locations for `businessId`
 * - Staff: strictly locations mapped in `user_locations`
 */
async function getAuthorizedLocationsForUser(
  businessId,
  user = null,
  runner = db,
  { includeInactive = false } = {}
) {
  const bizId = String(businessId || '').trim();
  if (!bizId) return [];

  const statusFilter = includeInactive ? '' : " AND l.status = 'Active'";
  const role = user && user.role ? String(user.role).trim() : null;

  if (role === 'Staff' && user.id) {
    const staffStatusFilter = includeInactive
      ? ''
      : " AND l.status = 'Active' AND (ul.status IS NULL OR ul.status = 'Active')";
    const [mappedRows] = await runner.execute(
      `SELECT ${LOCATION_SELECT_FIELDS_L}
         FROM locations l
         INNER JOIN user_locations ul ON ul.location_id = l.id
        WHERE ul.user_id = ?
          AND l.business_id = ?${staffStatusFilter}
        ORDER BY l.is_default DESC, l.name ASC`,
      [user.id, bizId]
    );
    return mappedRows;
  }

  let [allRows] = await runner.execute(
    `SELECT ${LOCATION_SELECT_FIELDS_L}
       FROM locations l
      WHERE l.business_id = ?${statusFilter}
      ORDER BY l.is_default DESC, l.name ASC`,
    [bizId]
  );

  // Lazily bootstrap default location if none exists yet (unless inactive filter removed all)
  if (allRows.length === 0) {
    const def = await getDefaultLocationForBusiness(bizId, runner);
    if (def && (includeInactive || def.status === 'Active')) {
      allRows = [def];
    }
  }
  return allRows;
}

/**
 * Derive location_id from operational context (terminal_id, table_id, floor_id, cash_shift_id, order_id)
 * when legacy POS or Smart Ordering callers omit `location_id`.
 */
async function resolveLocationIdFromContext(businessId, req, runner = db) {
  const bizId = String(businessId || '').trim();
  if (!bizId) return null;

  const rawTerm = req.headers?.['x-terminal-id'] ?? req.query?.terminal_id ?? req.body?.terminal_id;
  const termId = parseInt(rawTerm, 10);
  if (Number.isFinite(termId) && termId > 0) {
    const [rows] = await runner.execute(
      'SELECT location_id FROM terminals WHERE id = ? AND business_id = ? LIMIT 1',
      [termId, bizId]
    );
    if (rows[0]?.location_id) return Number(rows[0].location_id);
  }

  const rawTable = req.params?.tableId ?? req.query?.table_id ?? req.body?.table_id;
  const tableId = parseInt(rawTable, 10);
  if (Number.isFinite(tableId) && tableId > 0) {
    const [rows] = await runner.execute(
      'SELECT location_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1',
      [tableId, bizId]
    );
    if (rows[0]?.location_id) return Number(rows[0].location_id);
  }

  const rawFloor = req.params?.floorId ?? req.query?.floor_id ?? req.body?.floor_id;
  const floorId = parseInt(rawFloor, 10);
  if (Number.isFinite(floorId) && floorId > 0) {
    const [rows] = await runner.execute(
      'SELECT location_id FROM floors WHERE id = ? AND business_id = ? LIMIT 1',
      [floorId, bizId]
    );
    if (rows[0]?.location_id) return Number(rows[0].location_id);
  }

  const rawShift = req.query?.shift_id ?? req.query?.cash_shift_id ?? req.body?.shift_id ?? req.body?.cash_shift_id;
  const shiftId = parseInt(rawShift, 10);
  if (Number.isFinite(shiftId) && shiftId > 0) {
    const [rows] = await runner.execute(
      'SELECT location_id FROM cash_shifts WHERE id = ? AND business_id = ? LIMIT 1',
      [shiftId, bizId]
    );
    if (rows[0]?.location_id) return Number(rows[0].location_id);
  }

  const defLoc = await getDefaultLocationForBusiness(bizId, runner);
  return defLoc ? Number(defLoc.id) : null;
}

/**
 * Validate a single or array of location IDs against `businessId` (and optionally Staff access & Active status).
 */
async function validateLocationIdsForBusiness(
  businessId,
  rawLocationIds,
  { runner = db, requireActive = false, user = null } = {}
) {
  const bizId = String(businessId || '').trim();
  const ids = parseLocationIds(rawLocationIds);
  if (ids.length === 0) {
    return { valid: false, statusCode: 400, message: 'At least one valid location_id is required.', locationIds: [] };
  }

  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await runner.execute(
    `SELECT ${LOCATION_SELECT_FIELDS}
       FROM locations
      WHERE business_id = ? AND id IN (${placeholders})`,
    [bizId, ...ids]
  );

  if (rows.length !== ids.length) {
    const found = new Set(rows.map((r) => Number(r.id)));
    const missing = ids.filter((id) => !found.has(id));
    return {
      valid: false,
      statusCode: 404,
      message: `Location(s) [${missing.join(', ')}] do not exist for this business.`,
      locationIds: [],
    };
  }

  if (requireActive) {
    const inactive = rows.filter((r) => r.status !== 'Active');
    if (inactive.length > 0) {
      return {
        valid: false,
        statusCode: 400,
        message: `Location "${inactive[0].name}" is currently Inactive.`,
        locationIds: [],
      };
    }
  }

  if (user && String(user.role || '').trim() === 'Staff') {
    const allowed = await getAuthorizedLocationsForUser(bizId, user, runner, { includeInactive: !requireActive });
    const allowedSet = new Set(allowed.map((l) => Number(l.id)));
    const forbidden = ids.filter((id) => !allowedSet.has(id));
    if (forbidden.length > 0) {
      return {
        valid: false,
        statusCode: 403,
        message: 'Forbidden: You are not authorized to access one or more selected locations.',
        locationIds: [],
      };
    }
  }

  // Preserve requested ordering
  const byId = new Map(rows.map((r) => [Number(r.id), r]));
  return {
    valid: true,
    locationIds: ids,
    locations: ids.map((id) => byId.get(id)).filter(Boolean),
  };
}

/**
 * Helper for controllers to obtain concrete target locationIds for writes:
 * Uses `req.body.location_ids` if provided, else `req.body.location_id`, else `req.locationId`,
 * else default location when legacy callers omit it. Rejects `'all'` on single-location endpoints.
 */
async function resolveWriteLocationIds(req, { multi = false, requireActive = true } = {}) {
  const bizId = String(
    req?.businessId ||
    req?.user?.business_id ||
    req?.body?.business_id ||
    req?.body?.businessId ||
    req?.query?.business_id ||
    req?.query?.businessId ||
    ''
  ).trim();
  const bodyIds = parseLocationIds(req.body?.location_ids);
  if (multi && bodyIds.length > 0) {
    return validateLocationIdsForBusiness(bizId, bodyIds, { requireActive, user: req.user });
  }

  const explicitSingle = req.body?.location_id ?? req.body?.locationId ?? req.locationId;
  if (explicitSingle !== undefined && explicitSingle !== null && String(explicitSingle).trim() !== '' && !isAllLocationsToken(explicitSingle)) {
    const parsed = parseInt(explicitSingle, 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { valid: false, statusCode: 400, message: 'Invalid location_id.', locationIds: [] };
    }
    return validateLocationIdsForBusiness(bizId, [parsed], { requireActive, user: req.user });
  }

  if (req.locationScope === 'all') {
    if (multi && Array.isArray(req.allowedLocationIds) && req.allowedLocationIds.length > 0) {
      return {
        valid: true,
        locationIds: req.allowedLocationIds,
        locations: req.authorizedLocations || [],
      };
    }
    return {
      valid: false,
      statusCode: 400,
      message: 'Please select a specific location before performing this operation.',
      locationIds: [],
    };
  }

  const def = await getDefaultLocationForBusiness(bizId);
  if (!def) {
    return { valid: false, statusCode: 400, message: 'No active location configured for this business.', locationIds: [] };
  }
  return validateLocationIdsForBusiness(bizId, [def.id], { requireActive, user: req.user });
}

/**
 * Helper to build a safe parameterized SQL predicate for single OR authorized-multi location reads.
 * Returns `{ clause, params }` matching `${columnSql} = ?` or `${columnSql} IN (...)`.
 */
function buildLocationFilterSql(columnSql, req) {
  if (!req || (!req.locationScope && req.locationId === undefined && req.allowedLocationIds === undefined)) {
    return { clause: '1 = 1', params: [] };
  }
  if (req.locationId && Number.isFinite(Number(req.locationId))) {
    return { clause: `${columnSql} = ?`, params: [Number(req.locationId)] };
  }
  const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds.filter((n) => Number.isFinite(Number(n))) : [];
  if (allowed.length === 1) {
    return { clause: `${columnSql} = ?`, params: [allowed[0]] };
  }
  if (allowed.length > 1) {
    return {
      clause: `${columnSql} IN (${allowed.map(() => '?').join(',')})`,
      params: [...allowed],
    };
  }
  return { clause: '1 = 0', params: [] };
}

function buildOptionalLocationFilterSql(columnSql, { locationId = null, allowedLocationIds = null } = {}) {
  if (locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
    return { clause: ` AND ${columnSql} = ?`, params: [Number(locationId)] };
  }
  if (Array.isArray(allowedLocationIds)) {
    const allowed = allowedLocationIds.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0);
    if (allowed.length === 0) return { clause: ' AND 1 = 0', params: [] };
    if (allowed.length === 1) return { clause: ` AND ${columnSql} = ?`, params: [allowed[0]] };
    return { clause: ` AND ${columnSql} IN (${allowed.map(() => '?').join(',')})`, params: allowed };
  }
  return { clause: '', params: [] };
}

/**
 * Helper for junction table EXISTS filtering (multi-location assignable entities).
 */
function buildJunctionLocationFilterSql(junctionTable, fkColumn, parentAlias, req) {
  const locClause = buildLocationFilterSql(`loc_map.location_id`, req);
  if (locClause.clause === '1 = 0') {
    return { clause: '1 = 0', params: [] };
  }
  return {
    clause: `EXISTS (
      SELECT 1 FROM \`${junctionTable}\` loc_map
       WHERE loc_map.\`${fkColumn}\` = ${parentAlias}.id
         AND ${locClause.clause}
    )`,
    params: locClause.params,
  };
}

/**
 * Batch-load `{ entityId -> [{ id, name, location_code, status }] }` from a junction table.
 */
async function hydrateLocationsMap(junctionTable, fkColumn, entityIds = [], runner = db) {
  const ids = [...new Set((entityIds || []).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0))];
  const map = new Map();
  if (ids.length === 0) return map;

  const placeholders = ids.map(() => '?').join(',');
  const [rows] = await runner.execute(
    `SELECT m.\`${fkColumn}\` AS entity_id,
            l.id, l.name, l.location_code, l.is_default, l.status
       FROM \`${junctionTable}\` m
       INNER JOIN locations l ON l.id = m.location_id
      WHERE m.\`${fkColumn}\` IN (${placeholders})
      ORDER BY l.is_default DESC, l.name ASC`,
    ids
  );

  for (const r of rows) {
    const eid = Number(r.entity_id);
    if (!map.has(eid)) map.set(eid, []);
    map.get(eid).push({
      id: Number(r.id),
      name: r.name,
      location_code: r.location_code,
      is_default: Boolean(r.is_default),
      status: r.status,
    });
  }
  return map;
}

/**
 * Sync assigned location IDs for an entity without wiping existing override columns on
 * retained locations (deletes only unassigned locations, inserts newly added ones).
 */
async function syncEntityLocations(runner, junctionTable, fkColumn, businessId, entityId, locationIds = []) {
  const cleanIds = parseLocationIds(locationIds);
  const eid = parseInt(entityId, 10);
  const bizId = String(businessId || '').trim();
  if (!bizId || !Number.isFinite(eid) || eid <= 0) return [];

  if (cleanIds.length === 0) {
    await runner.execute(
      `DELETE FROM \`${junctionTable}\` WHERE \`${fkColumn}\` = ? AND business_id = ?`,
      [eid, bizId]
    );
    return [];
  }

  const placeholders = cleanIds.map(() => '?').join(', ');
  await runner.execute(
    `DELETE FROM \`${junctionTable}\`
      WHERE \`${fkColumn}\` = ? AND business_id = ? AND location_id NOT IN (${placeholders})`,
    [eid, bizId, ...cleanIds]
  );

  for (const locId of cleanIds) {
    await runner.execute(
      `INSERT IGNORE INTO \`${junctionTable}\` (business_id, \`${fkColumn}\`, location_id)
       VALUES (?, ?, ?)`,
      [bizId, eid, locId]
    );
  }
  return cleanIds;
}

/**
 * Resolve concrete location IDs assigned to a single entity.
 */
async function getEntityLocationIds(runner, junctionTable, fkColumn, entityId) {
  const eid = parseInt(entityId, 10);
  if (!Number.isFinite(eid) || eid <= 0) return [];
  const [rows] = await runner.execute(
    `SELECT location_id FROM \`${junctionTable}\` WHERE \`${fkColumn}\` = ? ORDER BY location_id ASC`,
    [eid]
  );
  return rows.map((r) => Number(r.location_id)).filter((n) => Number.isFinite(n) && n > 0);
}

/**
 * Batch-load per-location override rows `{ entityId -> [{ location_id, location_name, location_code, ...cols }] }`.
 */
async function hydrateLocationOverridesMap(
  junctionTable,
  fkColumn,
  entityIds = [],
  overrideCols = [],
  runner = db
) {
  const ids = [...new Set((entityIds || []).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0))];
  const map = new Map();
  if (ids.length === 0) return map;

  const cleanCols = (overrideCols || []).filter((c) => /^[a-zA-Z0-9_]+$/.test(c));
  const extraSelect = cleanCols.map((c) => `m.\`${c}\``).join(', ');
  const selectSql = `m.\`${fkColumn}\` AS entity_id, m.location_id, l.name AS location_name, l.location_code, l.is_default, l.status AS location_status${extraSelect ? ', ' + extraSelect : ''}`;
  const placeholders = ids.map(() => '?').join(',');

  const [rows] = await runner.execute(
    `SELECT ${selectSql}
       FROM \`${junctionTable}\` m
       INNER JOIN locations l ON l.id = m.location_id
      WHERE m.\`${fkColumn}\` IN (${placeholders})
      ORDER BY l.is_default DESC, l.name ASC`,
    ids
  );

  // Pull centralized `stocks` for product_locations overrides
  const prodStockMap = new Map();
  if (junctionTable === 'product_locations' && ids.length > 0) {
    const [stRows] = await runner.execute(
      `SELECT product_id, location_id, stock
         FROM stocks
        WHERE product_id IN (${placeholders}) AND variation_scope_id = 0`,
      ids
    );
    for (const sr of stRows) {
      prodStockMap.set(`${sr.product_id}:${sr.location_id}`, Number(sr.stock));
    }
  }

  for (const r of rows) {
    const eid = Number(r.entity_id);
    if (!map.has(eid)) map.set(eid, []);
    const entry = {
      location_id: Number(r.location_id),
      location_name: r.location_name,
      location_code: r.location_code,
      is_default: Boolean(r.is_default),
      location_status: r.location_status,
    };
    for (const c of cleanCols) {
      entry[c] = r[c];
    }
    if (junctionTable === 'product_locations') {
      const sKey = `${eid}:${entry.location_id}`;
      const hasStockRow = prodStockMap.has(sKey);
      const stockNum = hasStockRow ? prodStockMap.get(sKey) : 0;
      const trackBool = Boolean(entry.track_stock === 1 || entry.track_stock === true);
      entry.stock = stockNum;
      entry.has_stock_record = hasStockRow;
      if (trackBool) {
        entry.stock_status = stockNum > 0 ? 'InStock' : 'OutOfStock';
      }
    }
    map.get(eid).push(entry);
  }
  return map;
}

/**
 * Upsert per-location override rows for an entity without touching any non-listed locations.
 * `entries` is `[{ location_id, values: { col: val, ... } }]`.
 */
async function upsertEntityLocationOverrides(
  runner,
  junctionTable,
  fkColumn,
  businessId,
  entityId,
  entries = [],
  allowedCols = []
) {
  const bizId = String(businessId || '').trim();
  const eid = parseInt(entityId, 10);
  if (!bizId || !Number.isFinite(eid) || eid <= 0 || !Array.isArray(entries) || entries.length === 0) {
    return [];
  }

  const validCols = (allowedCols || []).filter((c) => /^[a-zA-Z0-9_]+$/.test(c));
  const updatedLocationIds = [];

  for (const rawEntry of entries) {
    if (!rawEntry) continue;
    const locId = parseInt(rawEntry.location_id ?? rawEntry.locationId, 10);
    if (!Number.isFinite(locId) || locId <= 0) continue;

    const vals = rawEntry.values && typeof rawEntry.values === 'object' ? rawEntry.values : {};
    const colsToSet = [];
    const paramsToSet = [];
    for (const c of validCols) {
      if (Object.prototype.hasOwnProperty.call(vals, c) && vals[c] !== undefined) {
        colsToSet.push(c);
        paramsToSet.push(vals[c]);
      }
    }

    const insertCols = ['business_id', fkColumn, 'location_id', ...colsToSet];
    const insertVals = [bizId, eid, locId, ...paramsToSet];
    const placeholders = insertCols.map(() => '?').join(', ');

    if (colsToSet.length > 0) {
      const updateClause = colsToSet.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
      await runner.execute(
        `INSERT INTO \`${junctionTable}\` (${insertCols.map((c) => `\`${c}\``).join(', ')})
         VALUES (${placeholders})
         ON DUPLICATE KEY UPDATE ${updateClause}`,
        insertVals
      );
    } else {
      await runner.execute(
        `INSERT IGNORE INTO \`${junctionTable}\` (${insertCols.map((c) => `\`${c}\``).join(', ')})
         VALUES (${placeholders})`,
        insertVals
      );
    }
    updatedLocationIds.push(locId);
  }
  return updatedLocationIds;
}

/**
 * Parse and validate `new_location_assignments` from Edit payloads and apply them along with
 * an optional single-location update (`targetLocationId`, `currentValues`) without altering
 * any other existing assigned locations.
 */
async function applyLocationScopedEdit(
  runner,
  {
    junctionTable,
    fkColumn,
    businessId,
    entityId,
    targetLocationId = null,
    currentValues = null,
    newLocationAssignments = [],
    allowedCols = [],
    user = null,
  }
) {
  const bizId = String(businessId || '').trim();
  const eid = parseInt(entityId, 10);
  if (!bizId || !Number.isFinite(eid) || eid <= 0) {
    return { valid: false, statusCode: 400, message: 'Invalid entity or business ID.' };
  }

  const entries = [];
  const parsedTargetLoc = parseInt(targetLocationId, 10);
  if (Number.isFinite(parsedTargetLoc) && parsedTargetLoc > 0 && currentValues) {
    entries.push({ location_id: parsedTargetLoc, values: currentValues });
  }

  const rawAssignments = Array.isArray(newLocationAssignments) ? newLocationAssignments : [];
  const newLocIds = [];
  for (const item of rawAssignments) {
    const lid = parseInt(item?.location_id ?? item?.locationId, 10);
    if (Number.isFinite(lid) && lid > 0) newLocIds.push(lid);
  }

  if (newLocIds.length > 0) {
    const check = await validateLocationIdsForBusiness(bizId, newLocIds, {
      runner,
      requireActive: false,
      user,
    });
    if (!check.valid) return check;
  }

  for (const item of rawAssignments) {
    const lid = parseInt(item?.location_id ?? item?.locationId, 10);
    if (!Number.isFinite(lid) || lid <= 0) continue;
    const mode = String(item?.mode || 'same').toLowerCase();
    const isCustomMode = mode === 'custom' || mode === 'another';
    const customVals = item?.values && typeof item.values === 'object' ? item.values : {};
    const mergedVals = isCustomMode
      ? { ...(currentValues || {}), ...customVals }
      : { ...(currentValues || {}) };
    entries.push({ location_id: lid, values: mergedVals });
  }

  if (entries.length > 0) {
    await upsertEntityLocationOverrides(runner, junctionTable, fkColumn, bizId, eid, entries, allowedCols);
  }

  return { valid: true, updatedLocationIds: entries.map((e) => e.location_id) };
}

/**
 * Parse `new_location_assignments` from JSON or multipart form-data body.
 */
function parseNewLocationAssignments(raw) {
  if (!raw) return [];
  let arr = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      arr = JSON.parse(trimmed);
    } catch (_) {
      return [];
    }
  }
  return Array.isArray(arr) ? arr : [];
}

/**
 * Resolve a concrete target location_id for single-location Edit / Read requests.
 */
function resolveTargetLocationIdFromReq(req) {
  const candidates = [
    req.body?.edit_location_id,
    req.body?.location_id,
    req.body?.locationId,
    req.query?.location_id,
    req.query?.locationId,
    req.locationScope === 'single' ? req.locationId : null,
  ];
  for (const c of candidates) {
    if (c !== undefined && c !== null && String(c).trim() !== '' && !isAllLocationsToken(c)) {
      const n = parseInt(c, 10);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * Hydrate `locations`, `location_ids`, `location_id`, and `location_overrides` onto entity rows.
 */
async function attachLocationMetadata(
  rows,
  { junctionTable, fkColumn, overrideCols = [], runner = db }
) {
  if (!rows || rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const [locMap, ovMap] = await Promise.all([
    hydrateLocationsMap(junctionTable, fkColumn, ids, runner),
    hydrateLocationOverridesMap(junctionTable, fkColumn, ids, overrideCols, runner),
  ]);
  return rows.map((r) => {
    const locs = locMap.get(Number(r.id)) || [];
    const overrides = ovMap.get(Number(r.id)) || [];
    return {
      ...r,
      location_id: r.location_id || locs[0]?.id || null,
      location_ids: locs.map((l) => l.id),
      locations: locs,
      location_overrides: overrides,
    };
  });
}

const PRODUCT_OVERRIDE_COLS = [
  'price',
  'track_stock',
  'stock_status',
  'label_printer_enabled',
  'status',
  'serving_start_date',
  'serving_end_date',
  'serving_start_time',
  'serving_end_time',
  'serving_days',
  'serving_sequence',
  'product_tax_enabled',
  'product_tax_type',
  'product_tax_id',
  'product_tax_group_id',
  'product_tax_name',
  'product_tax_percentage',
];

/**
 * Build a LEFT JOIN selecting a single representative row from `junctionTable`
 * for `parentAlias`: exact `req.locationId` when in single-location mode, or
 * the business default / lowest authorized assigned `location_id` in `'all'` mode.
 */
function buildDefaultOverrideJoinSql(
  junctionTable,
  fkColumn,
  parentAlias = 'p',
  ovAlias = 'pl_ov',
  req = {}
) {
  const singleLoc = Boolean(req && req.locationId);
  if (singleLoc) {
    return {
      singleLoc: true,
      joinSql: `LEFT JOIN \`${junctionTable}\` ${ovAlias} ON ${ovAlias}.\`${fkColumn}\` = ${parentAlias}.id AND ${ovAlias}.location_id = ?`,
      params: [req.locationId],
    };
  }

  const allowedIds = Array.isArray(req?.allowedLocationIds)
    ? req.allowedLocationIds.map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0)
    : [];
  const defaultLoc = Array.isArray(req?.authorizedLocations)
    ? req.authorizedLocations.find((l) => Boolean(l.is_default))
    : null;
  const preferredLocId = defaultLoc ? Number(defaultLoc.id) : null;

  let scopeWhere = '';
  const params = [];
  if (allowedIds.length > 0) {
    scopeWhere = ` AND j_pick.location_id IN (${allowedIds.map(() => '?').join(', ')})`;
    params.push(...allowedIds);
  }

  const orderExpr = preferredLocId
    ? `CASE WHEN j_pick.location_id = ? THEN 0 ELSE 1 END, j_pick.location_id ASC`
    : `j_pick.location_id ASC`;
  if (preferredLocId) {
    params.push(preferredLocId);
  }

  const joinSql = `LEFT JOIN \`${junctionTable}\` ${ovAlias}
    ON ${ovAlias}.\`${fkColumn}\` = ${parentAlias}.id
   AND ${ovAlias}.location_id = (
     SELECT j_pick.location_id
       FROM \`${junctionTable}\` j_pick
      WHERE j_pick.\`${fkColumn}\` = ${parentAlias}.id${scopeWhere}
      ORDER BY ${orderExpr}
      LIMIT 1
   )`;

  return { singleLoc: false, joinSql, params };
}

/**
 * Shared SELECT projection for products using `product_locations` (`ovAlias`)
 * for all location-scoped fields and `products` (`alias`) for master fields.
 */
function buildEffectiveProductSelectSql(alias = 'p', ovAlias = 'pl_ov') {
  const stockSubquery = `COALESCE((SELECT st_ov.stock FROM stocks st_ov WHERE st_ov.business_id = ${alias}.business_id AND st_ov.location_id = ${ovAlias}.location_id AND st_ov.product_id = ${alias}.id AND st_ov.variation_scope_id = 0 LIMIT 1), 0)`;
  return `${alias}.id, ${alias}.business_id, ${alias}.name, ${alias}.subtitle, ${alias}.category_id,
          ${alias}.sku, ${alias}.barcode, ${alias}.brand,
          COALESCE(${ovAlias}.price, 0.00) AS price,
          ${stockSubquery} AS stock,
          COALESCE(${ovAlias}.track_stock, 0) AS track_stock,
          COALESCE(${ovAlias}.label_printer_enabled, 0) AS label_printer_enabled,
          COALESCE(${ovAlias}.status, 'Active') AS status,
          CASE WHEN COALESCE(${ovAlias}.track_stock, 0) = 1
            THEN IF(${stockSubquery} > 0, 'InStock', 'OutOfStock')
            ELSE COALESCE(${ovAlias}.stock_status, 'InStock')
          END AS stock_status,
          ${alias}.image_url, ${alias}.product_type, ${alias}.has_variations, ${alias}.created_at,
          GREATEST(${alias}.updated_at, COALESCE(${ovAlias}.updated_at, ${alias}.updated_at)) AS updated_at,
          ${ovAlias}.serving_start_date AS serving_start_date,
          ${ovAlias}.serving_end_date AS serving_end_date,
          ${ovAlias}.serving_start_time AS serving_start_time,
          ${ovAlias}.serving_end_time AS serving_end_time,
          ${ovAlias}.serving_days AS serving_days,
          ${ovAlias}.serving_sequence AS serving_sequence,
          COALESCE(${ovAlias}.product_tax_enabled, 0) AS product_tax_enabled,
          ${ovAlias}.product_tax_type AS product_tax_type,
          ${ovAlias}.product_tax_id AS product_tax_id,
          ${ovAlias}.product_tax_group_id AS product_tax_group_id,
          ${ovAlias}.product_tax_name AS product_tax_name,
          ${ovAlias}.product_tax_percentage AS product_tax_percentage`;
}

module.exports = {
  LOCATION_SELECT_FIELDS,
  PRODUCT_OVERRIDE_COLS,
  buildDefaultOverrideJoinSql,
  buildEffectiveProductSelectSql,
  extractRawLocationId,
  isAllLocationsToken,
  parseLocationIds,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getDefaultLocationForBusiness,
  getAuthorizedLocationsForUser,
  resolveLocationIdFromContext,
  validateLocationIdsForBusiness,
  resolveWriteLocationIds,
  buildLocationFilterSql,
  buildOptionalLocationFilterSql,
  buildJunctionLocationFilterSql,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
  attachLocationMetadata,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  getEntityLocationIds,
};
