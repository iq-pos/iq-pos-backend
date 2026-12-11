const db = require('../config/db');
const {
  parseCommissionEnabledFlag,
  isCommissionEnabledInDb,
  isSalesCommissionModuleEnabled,
  deactivateSalesCommissionConfig,
} = require('../services/commissionService');
const {
  resolveWriteLocationIds,
  validateLocationIdsForBusiness,
  buildLocationFilterSql,
  buildJunctionLocationFilterSql,
  buildDefaultOverrideJoinSql,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
  parseLocationIds,
  getDefaultLocationForBusiness,
} = require('../utils/locationValidator');

const COMMISSION_GROUP_OVERRIDE_COLS = [
  'commission_type',
  'minimum_units',
  'minimum_order_amount',
  'commission_value',
  'status',
];

const round2 = (n) =>
  Math.round(((parseFloat(n) || 0) + Number.EPSILON) * 100) / 100;

const CONFIG_TYPES = ['None', 'Fixed', 'Percentage'];
const GROUP_TARGETS = ['Product', 'Category'];
const GROUP_COMM_TYPES = ['Fixed', 'Percentage'];
const STATUSES = ['Active', 'Inactive'];

function parseDateBounds(startDateRaw, endDateRaw) {
  const startStr = startDateRaw ? String(startDateRaw).trim() : '';
  const endStr = endDateRaw ? String(endDateRaw).trim() : '';

  let startBound = null;
  let endBound = null;

  if (startStr) {
    startBound = /^\d{4}-\d{2}-\d{2}$/.test(startStr)
      ? `${startStr} 00:00:00`
      : startStr;
  }
  if (endStr) {
    endBound = /^\d{4}-\d{2}-\d{2}$/.test(endStr)
      ? `${endStr} 23:59:59`
      : endStr;
  }
  return { startBound, endBound };
}

function parseUniqueIntIds(arr) {
  if (!Array.isArray(arr)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const id = parseInt(raw, 10);
    if (Number.isFinite(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

async function resolveSingleConfigLocationId(req, businessId) {
  if (req && req.locationScope === 'single' && req.locationId) {
    return Number(req.locationId);
  }
  const def = await getDefaultLocationForBusiness(businessId, db);
  return def ? Number(def.id) : null;
}

async function authorizeCommissionGroup(groupId, businessId, req, runner = db) {
  const [rows] = await runner.execute(
    `SELECT id, target_type
       FROM commission_groups
      WHERE id = ? AND business_id = ? AND is_deleted = 0
      FOR UPDATE`,
    [groupId, businessId]
  );
  if (rows.length === 0) {
    return { found: false, authorized: false, row: null, assignedLocIds: [] };
  }
  const row = rows[0];
  const assignedLocIds = await getEntityLocationIds(
    runner,
    'commission_group_locations',
    'commission_group_id',
    row.id
  );
  if (!req || !req.locationScope) {
    return { found: true, authorized: true, row, assignedLocIds };
  }
  if (assignedLocIds.length === 0) {
    return { found: true, authorized: req.user?.role !== 'Staff', row, assignedLocIds };
  }
  if (req.locationScope === 'all') {
    const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : [];
    return {
      found: true,
      authorized: assignedLocIds.some((lid) => allowed.includes(lid)),
      row,
      assignedLocIds,
    };
  }
  return {
    found: true,
    authorized: assignedLocIds.includes(Number(req.locationId)),
    row,
    assignedLocIds,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Business-Level Sales Commission Configuration
// ─────────────────────────────────────────────────────────────────────────────

async function getConfig(req, res) {
  try {
    const businessId = req.businessId;
    const targetLocationId = await resolveSingleConfigLocationId(req, businessId);
    const moduleEnabled = await isSalesCommissionModuleEnabled(db, businessId, targetLocationId);

    const [rows] = targetLocationId
      ? await db.execute(
          `SELECT id, business_id, location_id, is_commission_enabled, commission_type, minimum_order_amount,
                  fixed_commission_amount, commission_percentage, status, updated_at
             FROM sales_commission_configs
            WHERE business_id = ? AND location_id = ? LIMIT 1`,
          [businessId, targetLocationId]
        )
      : await db.execute(
          `SELECT id, business_id, location_id, is_commission_enabled, commission_type, minimum_order_amount,
                  fixed_commission_amount, commission_percentage, status, updated_at
             FROM sales_commission_configs
            WHERE business_id = ? LIMIT 1`,
          [businessId]
        );

    const cfg = rows[0] || {
      business_id: businessId,
      location_id: targetLocationId,
      is_commission_enabled: 0,
      commission_type: 'None',
      minimum_order_amount: 0,
      fixed_commission_amount: 0,
      commission_percentage: 0,
      status: 'Active',
      updated_at: null,
    };

    let enabled = Number(cfg.is_commission_enabled) === 1;
    if (!moduleEnabled && enabled) {
      await deactivateSalesCommissionConfig(db, businessId, targetLocationId);
      enabled = false;
    }
    if (!moduleEnabled) {
      enabled = false;
    }

    return res.status(200).json({
      success: true,
      config: {
        business_id: businessId,
        location_id: cfg.location_id != null ? Number(cfg.location_id) : targetLocationId,
        module_enabled: moduleEnabled,
        is_commission_enabled: enabled,
        sales_commission_enabled: enabled,
        commission_type: cfg.commission_type,
        minimum_order_amount: round2(cfg.minimum_order_amount),
        fixed_commission_amount: round2(cfg.fixed_commission_amount),
        commission_percentage: round2(cfg.commission_percentage),
        status: cfg.status || 'Active',
        updated_at: cfg.updated_at || null,
      },
    });
  } catch (error) {
    console.error('salesCommission.getConfig error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

async function upsertConfig(req, res) {
  try {
    const businessId = req.businessId;
    const locCheck = await resolveWriteLocationIds(req, { multi: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    const body = req.body || {};
    const parsedFlag = parseCommissionEnabledFlag(
      body.is_commission_enabled ?? body.sales_commission_enabled
    );

    const [existingRows] = await db.execute(
      `SELECT is_commission_enabled, commission_type, minimum_order_amount,
              fixed_commission_amount, commission_percentage, status
         FROM sales_commission_configs
        WHERE business_id = ? AND location_id = ? LIMIT 1`,
      [businessId, targetLocationId]
    );
    const existing = existingRows[0] || null;

    const incomingType =
      body.commission_type !== undefined
        ? body.commission_type
        : (existing ? existing.commission_type : 'None');
    const incomingStatus =
      body.status !== undefined
        ? body.status
        : (existing ? existing.status : 'Active');

    const nextEnabled =
      parsedFlag !== null
        ? (parsedFlag ? 1 : 0)
        : (existing
            ? Number(existing.is_commission_enabled) === 1 ? 1 : 0
            : (incomingType !== 'None' && incomingStatus === 'Active' ? 1 : 0));

    const moduleEnabled = await isSalesCommissionModuleEnabled(db, businessId, targetLocationId);
    if (!moduleEnabled && nextEnabled === 1) {
      await deactivateSalesCommissionConfig(db, businessId, targetLocationId);
      return res.status(403).json({
        success: false,
        message: 'Sales Commission Module is disabled. Enable it in Super Admin / Business Details before enabling Business Sales Commission.',
        module_enabled: false,
      });
    }

    // When toggling OFF without changing config fields, preserve existing rule values cleanly
    if (nextEnabled === 0 && body.commission_type === undefined) {
      const keepType = existing ? existing.commission_type : 'None';
      const keepMin = existing ? round2(existing.minimum_order_amount) : 0;
      const keepFixed = existing ? round2(existing.fixed_commission_amount) : 0;
      const keepPct = existing ? round2(existing.commission_percentage) : 0;
      const keepStatus = existing ? existing.status : 'Active';

      await db.execute(
        `INSERT INTO sales_commission_configs
           (business_id, location_id, is_commission_enabled, commission_type, minimum_order_amount, fixed_commission_amount, commission_percentage, status)
         VALUES (?, ?, 0, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           is_commission_enabled = 0`,
        [businessId, targetLocationId, keepType, keepMin, keepFixed, keepPct, keepStatus]
      );
      return getConfig(req, res);
    }

    const commission_type = incomingType || 'None';
    const status = incomingStatus || 'Active';
    const minimum_order_amount =
      body.minimum_order_amount !== undefined
        ? body.minimum_order_amount
        : (existing ? existing.minimum_order_amount : 0);
    const fixed_commission_amount =
      body.fixed_commission_amount !== undefined
        ? body.fixed_commission_amount
        : (existing ? existing.fixed_commission_amount : 0);
    const commission_percentage =
      body.commission_percentage !== undefined
        ? body.commission_percentage
        : (existing ? existing.commission_percentage : 0);

    if (!CONFIG_TYPES.includes(commission_type)) {
      return res.status(400).json({
        success: false,
        message: 'commission_type must be None, Fixed, or Percentage.',
      });
    }
    if (!STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'status must be Active or Inactive.',
      });
    }

    const minAmt = Number(minimum_order_amount ?? 0);
    const fixedAmt = Number(fixed_commission_amount ?? 0);
    const pct = Number(commission_percentage ?? 0);

    if (!Number.isFinite(minAmt) || minAmt < 0) {
      return res.status(400).json({
        success: false,
        message: 'Minimum order amount must be 0 or greater.',
      });
    }
    if (!Number.isFinite(fixedAmt) || fixedAmt < 0) {
      return res.status(400).json({
        success: false,
        message: 'Fixed commission amount must be 0 or greater.',
      });
    }
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      return res.status(400).json({
        success: false,
        message: 'Commission percentage must be between 0 and 100.',
      });
    }

    await db.execute(
      `INSERT INTO sales_commission_configs
         (business_id, location_id, is_commission_enabled, commission_type, minimum_order_amount, fixed_commission_amount, commission_percentage, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         is_commission_enabled = VALUES(is_commission_enabled),
         commission_type = VALUES(commission_type),
         minimum_order_amount = VALUES(minimum_order_amount),
         fixed_commission_amount = VALUES(fixed_commission_amount),
         commission_percentage = VALUES(commission_percentage),
         status = VALUES(status)`,
      [
        businessId,
        targetLocationId,
        nextEnabled,
        commission_type,
        round2(minAmt),
        round2(fixedAmt),
        round2(pct),
        status,
      ]
    );

    return getConfig(req, res);
  } catch (error) {
    console.error('salesCommission.upsertConfig error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Commission Group Management (Product & Category Groups)
// ─────────────────────────────────────────────────────────────────────────────

async function hydrateGroupsForBusiness(runner, businessId, groupIds = null, { req = null, locationId = null } = {}) {
  const explicitLocNum = Number(locationId);
  const readLocId =
    locationId !== null && locationId !== undefined && Number.isFinite(explicitLocNum) && explicitLocNum > 0
      ? explicitLocNum
      : (req && req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null);
  const singleLoc = Boolean(readLocId);
  const cgOvJoin = singleLoc
    ? {
        joinSql: 'LEFT JOIN commission_group_locations cgl_ov ON cgl_ov.commission_group_id = cg.id AND cgl_ov.location_id = ?',
        params: [readLocId],
      }
    : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl_ov', req || {});

  let sql = `SELECT cg.id, cg.business_id, cg.name, cg.target_type,
              COALESCE(cgl_ov.commission_type, 'Fixed') AS commission_type,
              COALESCE(cgl_ov.minimum_units, 0) AS minimum_units,
              COALESCE(cgl_ov.minimum_order_amount, 0.00) AS minimum_order_amount,
              COALESCE(cgl_ov.commission_value, 0.00) AS commission_value,
              COALESCE(cgl_ov.status, 'Active') AS status,
              cg.created_at,
              GREATEST(cg.updated_at, COALESCE(cgl_ov.updated_at, cg.updated_at)) AS updated_at
         FROM commission_groups cg
         ${cgOvJoin.joinSql}
        WHERE cg.business_id = ? AND cg.is_deleted = 0`;
  const params = [...cgOvJoin.params, businessId];

  if (Array.isArray(groupIds) && groupIds.length > 0) {
    const placeholders = groupIds.map(() => '?').join(', ');
    sql += ` AND cg.id IN (${placeholders})`;
    params.push(...groupIds);
  } else if (req && req.locationScope) {
    const locFilter = buildJunctionLocationFilterSql(
      'commission_group_locations',
      'commission_group_id',
      'cg',
      req
    );
    sql += ` AND ${locFilter.clause}`;
    params.push(...locFilter.params);
  }
  sql += ' ORDER BY cg.id DESC';

  const [groups] = await runner.execute(sql, params);
  if (groups.length === 0) return [];

  const ids = groups.map((g) => g.id);
  const ph = ids.map(() => '?').join(', ');

  const prodOvJoin = singleLoc
    ? {
        joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
        params: [readLocId],
      }
    : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req || {});
  const [prodMaps] = await runner.execute(
    `SELECT cgp.commission_group_id, p.id, p.name, COALESCE(pl_ov.price, 0.00) AS price, p.category_id
       FROM commission_group_products cgp
       INNER JOIN products p ON p.id = cgp.product_id AND p.business_id = cgp.business_id
       ${prodOvJoin.joinSql}
      WHERE cgp.business_id = ? AND cgp.commission_group_id IN (${ph})
      ORDER BY p.name ASC`,
    [...prodOvJoin.params, businessId, ...ids]
  );

  const [catMaps] = await runner.execute(
    `SELECT cgc.commission_group_id, c.id, c.name
       FROM commission_group_categories cgc
       INNER JOIN categories c ON c.id = cgc.category_id AND c.business_id = cgc.business_id
      WHERE cgc.business_id = ? AND cgc.commission_group_id IN (${ph})
      ORDER BY c.name ASC`,
    [businessId, ...ids]
  );

  const [locMap, ovMap] = await Promise.all([
    hydrateLocationsMap('commission_group_locations', 'commission_group_id', ids, runner),
    hydrateLocationOverridesMap('commission_group_locations', 'commission_group_id', ids, COMMISSION_GROUP_OVERRIDE_COLS, runner),
  ]);

  const prodByGroup = new Map();
  for (const row of prodMaps) {
    if (!prodByGroup.has(row.commission_group_id)) {
      prodByGroup.set(row.commission_group_id, []);
    }
    prodByGroup.get(row.commission_group_id).push({
      id: Number(row.id),
      name: row.name,
      price: round2(row.price),
      category_id: row.category_id != null ? Number(row.category_id) : null,
    });
  }

  const catByGroup = new Map();
  for (const row of catMaps) {
    if (!catByGroup.has(row.commission_group_id)) {
      catByGroup.set(row.commission_group_id, []);
    }
    catByGroup.get(row.commission_group_id).push({
      id: Number(row.id),
      name: row.name,
    });
  }

  return groups.map((g) => {
    const prods = prodByGroup.get(g.id) || [];
    const cats = catByGroup.get(g.id) || [];
    const locs = locMap.get(Number(g.id)) || [];
    const overrides = ovMap.get(Number(g.id)) || [];
    return {
      id: Number(g.id),
      business_id: g.business_id,
      location_id: readLocId || locs[0]?.id || null,
      location_ids: locs.map((l) => l.id),
      locations: locs,
      location_overrides: overrides,
      name: g.name,
      target_type: g.target_type,
      commission_type: g.commission_type,
      minimum_units: Math.max(0, parseInt(g.minimum_units, 10) || 0),
      minimum_amount: round2(g.minimum_order_amount),
      minimum_order_amount: round2(g.minimum_order_amount),
      commission_value: round2(g.commission_value),
      status: g.status,
      product_ids: prods.map((p) => p.id),
      products: prods,
      category_ids: cats.map((c) => c.id),
      categories: cats,
      created_at: g.created_at,
      updated_at: g.updated_at,
    };
  });
}

async function verifyTargetAssignments(
  conn,
  { businessId, targetType, targetIds, status, excludeGroupId = null, locationIds = [] }
) {
  if (targetIds.length === 0) {
    return {
      ok: false,
      statusCode: 400,
      message:
        targetType === 'Product'
          ? 'Please select at least one product for this commission group.'
          : 'Please select at least one category for this commission group.',
    };
  }

  const ph = targetIds.map(() => '?').join(', ');
  const cleanLocIds = Array.isArray(locationIds) ? locationIds.map(Number).filter((n) => n > 0) : [];
  const locOverlapSql =
    cleanLocIds.length > 0
      ? ` AND EXISTS (
            SELECT 1 FROM commission_group_locations cgl
             WHERE cgl.commission_group_id = cg.id
               AND cgl.location_id IN (${cleanLocIds.map(() => '?').join(', ')})
               AND COALESCE(cgl.status, 'Active') = 'Active'
          )`
      : ` AND EXISTS (
            SELECT 1 FROM commission_group_locations cgl
             WHERE cgl.commission_group_id = cg.id
               AND COALESCE(cgl.status, 'Active') = 'Active'
          )`;

  if (targetType === 'Product') {
    const [owned] = await conn.execute(
      `SELECT id FROM products WHERE business_id = ? AND id IN (${ph})`,
      [businessId, ...targetIds]
    );
    if (owned.length !== targetIds.length) {
      return {
        ok: false,
        statusCode: 400,
        message: 'One or more selected products do not belong to this business.',
      };
    }

    if (status === 'Active') {
      let conflictSql = `
        SELECT p.name, cg.name AS group_name
          FROM commission_group_products cgp
          INNER JOIN commission_groups cg ON cg.id = cgp.commission_group_id
          INNER JOIN products p ON p.id = cgp.product_id
         WHERE cgp.business_id = ?
           AND cg.business_id = ?
           AND cg.target_type = 'Product'
           AND cg.is_deleted = 0
           AND cgp.product_id IN (${ph})${locOverlapSql}`;
      const conflictParams = [businessId, businessId, ...targetIds, ...cleanLocIds];
      if (excludeGroupId !== null) {
        conflictSql += ' AND cg.id <> ?';
        conflictParams.push(excludeGroupId);
      }
      const [conflicts] = await conn.execute(`${conflictSql} LIMIT 1`, conflictParams);
      if (conflicts.length > 0) {
        return {
          ok: false,
          statusCode: 409,
          message: `Product "${conflicts[0].name}" is already assigned to active commission group "${conflicts[0].group_name}" in one of the selected locations.`,
        };
      }
    }
  } else {
    const [owned] = await conn.execute(
      `SELECT id FROM categories WHERE business_id = ? AND id IN (${ph})`,
      [businessId, ...targetIds]
    );
    if (owned.length !== targetIds.length) {
      return {
        ok: false,
        statusCode: 400,
        message: 'One or more selected categories do not belong to this business.',
      };
    }

    if (status === 'Active') {
      let conflictSql = `
        SELECT c.name, cg.name AS group_name
          FROM commission_group_categories cgc
          INNER JOIN commission_groups cg ON cg.id = cgc.commission_group_id
          INNER JOIN categories c ON c.id = cgc.category_id
         WHERE cgc.business_id = ?
           AND cg.business_id = ?
           AND cg.target_type = 'Category'
           AND cg.is_deleted = 0
           AND cgc.category_id IN (${ph})${locOverlapSql}`;
      const conflictParams = [businessId, businessId, ...targetIds, ...cleanLocIds];
      if (excludeGroupId !== null) {
        conflictSql += ' AND cg.id <> ?';
        conflictParams.push(excludeGroupId);
      }
      const [conflicts] = await conn.execute(`${conflictSql} LIMIT 1`, conflictParams);
      if (conflicts.length > 0) {
        return {
          ok: false,
          statusCode: 409,
          message: `Category "${conflicts[0].name}" is already assigned to active commission group "${conflicts[0].group_name}" in one of the selected locations.`,
        };
      }
    }
  }

  return { ok: true };
}

function validateGroupInput(body = {}) {
  const {
    name,
    target_type,
    commission_type,
    minimum_units = 0,
    minimum_amount,
    minimum_order_amount = 0,
    commission_value = 0,
    status = 'Active',
    product_ids = [],
    category_ids = [],
  } = body;

  const trimmedName = String(name || '').trim();
  if (!trimmedName) {
    return { ok: false, message: 'Commission group name is required.' };
  }
  if (!GROUP_TARGETS.includes(target_type)) {
    return { ok: false, message: 'target_type must be Product or Category.' };
  }
  if (!GROUP_COMM_TYPES.includes(commission_type)) {
    return { ok: false, message: 'commission_type must be Fixed or Percentage.' };
  }
  if (!STATUSES.includes(status)) {
    return { ok: false, message: 'status must be Active or Inactive.' };
  }

  const rawUnits = minimum_units === '' || minimum_units === null || minimum_units === undefined ? 0 : Number(minimum_units);
  if (!Number.isFinite(rawUnits) || Math.floor(rawUnits) !== rawUnits || rawUnits < 0) {
    return { ok: false, message: 'Minimum units must be a whole number of 0 or greater.' };
  }

  const rawMinAmt = minimum_amount !== undefined && minimum_amount !== null && minimum_amount !== ''
    ? minimum_amount
    : minimum_order_amount;
  const minAmt = Number(rawMinAmt ?? 0);
  const val = Number(commission_value ?? 0);
  if (!Number.isFinite(minAmt) || minAmt < 0) {
    return { ok: false, message: 'Minimum amount must be 0 or greater.' };
  }
  if (!Number.isFinite(val) || val < 0) {
    return { ok: false, message: 'Commission value must be 0 or greater.' };
  }
  if (commission_type === 'Percentage' && val > 100) {
    return { ok: false, message: 'Commission percentage cannot exceed 100%.' };
  }

  return {
    ok: true,
    value: {
      name: trimmedName,
      target_type,
      commission_type,
      minimum_units: rawUnits,
      minimum_order_amount: round2(minAmt),
      commission_value: round2(val),
      status,
      product_ids: parseUniqueIntIds(product_ids),
      category_ids: parseUniqueIntIds(category_ids),
    },
  };
}

async function listGroups(req, res) {
  try {
    const groups = await hydrateGroupsForBusiness(db, req.businessId, null, { req });
    return res.status(200).json({ success: true, groups });
  } catch (error) {
    console.error('salesCommission.listGroups error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

async function createGroup(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = req.businessId;
    const locCheck = await resolveWriteLocationIds(req, { multi: true });
    if (!locCheck.valid) {
      conn.release();
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const writeLocationIds = locCheck.locationIds;

    const parsed = validateGroupInput(req.body);
    if (!parsed.ok) {
      conn.release();
      return res.status(400).json({ success: false, message: parsed.message });
    }
    const v = parsed.value;
    const targetIds = v.target_type === 'Product' ? v.product_ids : v.category_ids;

    await conn.beginTransaction();

    const check = await verifyTargetAssignments(conn, {
      businessId,
      targetType: v.target_type,
      targetIds,
      status: v.status,
      locationIds: writeLocationIds,
    });
    if (!check.ok) {
      await conn.rollback();
      conn.release();
      return res.status(check.statusCode).json({ success: false, message: check.message });
    }

    const [insRes] = await conn.execute(
      `INSERT INTO commission_groups
         (business_id, name, target_type)
       VALUES (?, ?, ?)`,
      [
        businessId,
        v.name,
        v.target_type,
      ]
    );
    const groupId = insRes.insertId;

    const initOvValues = {
      commission_type: v.commission_type,
      minimum_units: v.minimum_units,
      minimum_order_amount: v.minimum_order_amount,
      commission_value: v.commission_value,
      status: v.status,
    };
    await upsertEntityLocationOverrides(
      conn,
      'commission_group_locations',
      'commission_group_id',
      businessId,
      groupId,
      writeLocationIds.map((lid) => ({ location_id: lid, values: initOvValues })),
      COMMISSION_GROUP_OVERRIDE_COLS
    );

    if (v.target_type === 'Product') {
      for (const pid of targetIds) {
        await conn.execute(
          `INSERT INTO commission_group_products (business_id, commission_group_id, product_id)
           VALUES (?, ?, ?)`,
          [businessId, groupId, pid]
        );
      }
    } else {
      for (const cid of targetIds) {
        await conn.execute(
          `INSERT INTO commission_group_categories (business_id, commission_group_id, category_id)
           VALUES (?, ?, ?)`,
          [businessId, groupId, cid]
        );
      }
    }

    await conn.commit();
    conn.release();

    const [group] = await hydrateGroupsForBusiness(db, businessId, [groupId]);
    return res.status(201).json({
      success: true,
      message: 'Commission group created successfully.',
      group,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('salesCommission.createGroup error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

/**
 * Validates and builds location override fields for a commission group.
 */
function buildCommissionGroupOverrideValues(input = {}, baseRow = {}) {
  const commissionType = input.commission_type !== undefined ? input.commission_type : baseRow.commission_type;
  const status = input.status !== undefined ? input.status : (baseRow.status || 'Active');
  if (!GROUP_COMM_TYPES.includes(commissionType)) {
    return { ok: false, message: 'commission_type must be Fixed or Percentage.' };
  }
  if (!STATUSES.includes(status)) {
    return { ok: false, message: 'status must be Active or Inactive.' };
  }

  const rawUnitsSrc = input.minimum_units !== undefined ? input.minimum_units : baseRow.minimum_units;
  const rawUnits = rawUnitsSrc === '' || rawUnitsSrc === null || rawUnitsSrc === undefined ? 0 : Number(rawUnitsSrc);
  if (!Number.isFinite(rawUnits) || Math.floor(rawUnits) !== rawUnits || rawUnits < 0) {
    return { ok: false, message: 'Minimum units must be a whole number of 0 or greater.' };
  }

  const rawMinAmt =
    input.minimum_amount !== undefined && input.minimum_amount !== null && input.minimum_amount !== ''
      ? input.minimum_amount
      : (input.minimum_order_amount !== undefined && input.minimum_order_amount !== null && input.minimum_order_amount !== ''
        ? input.minimum_order_amount
        : baseRow.minimum_order_amount);
  const minAmt = Number(rawMinAmt ?? 0);
  const val = Number(input.commission_value !== undefined ? input.commission_value : (baseRow.commission_value ?? 0));
  if (!Number.isFinite(minAmt) || minAmt < 0) {
    return { ok: false, message: 'Minimum amount must be 0 or greater.' };
  }
  if (!Number.isFinite(val) || val < 0) {
    return { ok: false, message: 'Commission value must be 0 or greater.' };
  }
  if (commissionType === 'Percentage' && val > 100) {
    return { ok: false, message: 'Commission percentage cannot exceed 100%.' };
  }

  return {
    ok: true,
    values: {
      commission_type: commissionType,
      minimum_units: rawUnits,
      minimum_order_amount: round2(minAmt),
      commission_value: round2(val),
      status,
    },
  };
}

async function loadGroupTargetIds(conn, businessId, groupId, targetType) {
  const [mapped] = targetType === 'Product'
    ? await conn.execute(
      'SELECT product_id AS tid FROM commission_group_products WHERE business_id = ? AND commission_group_id = ?',
      [businessId, groupId]
    )
    : await conn.execute(
      'SELECT category_id AS tid FROM commission_group_categories WHERE business_id = ? AND commission_group_id = ?',
      [businessId, groupId]
    );
  return mapped.map((m) => Number(m.tid));
}

async function updateGroup(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = req.businessId;
    const groupId = parseInt(req.params.id, 10);
    if (!groupId) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid commission group id.' });
    }

    const editScopeRaw = String(req.body?.edit_scope || '').trim().toLowerCase();
    const explicitBodyLoc = req.body?.location_id !== undefined ? parseLocationIds([req.body.location_id])[0] || null : null;
    const explicitQueryLoc = req.query?.location_id !== undefined ? parseLocationIds([req.query.location_id])[0] || null : null;
    const targetLocId = explicitBodyLoc || explicitQueryLoc || resolveTargetLocationIdFromReq(req);
    let newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);

    const normalizeCgAssignments = (rawList, fallbackRow) => {
      const normalized = [];
      for (const item of rawList) {
        const mode = String(item?.mode || 'same').toLowerCase();
        if (mode === 'custom' || mode === 'another') {
          const ov = buildCommissionGroupOverrideValues(item.values || {}, fallbackRow);
          if (!ov.ok) return { ok: false, message: `Location ${item.location_id}: ${ov.message}` };
          normalized.push({ location_id: item.location_id, mode: 'custom', values: ov.values });
        } else {
          normalized.push({ location_id: item.location_id, mode: 'same' });
        }
      }
      return { ok: true, assignments: normalized };
    };

    await conn.beginTransaction();

    const access = await authorizeCommissionGroup(groupId, businessId, req, conn);
    if (!access.found) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'Commission group not found.' });
    }
    if (!access.authorized) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Commission group is not assigned to the selected location.',
      });
    }

    if (editScopeRaw === 'assign_locations' && newLocationAssignments.length === 0 && Array.isArray(req.body?.location_ids)) {
      newLocationAssignments = parseLocationIds(req.body.location_ids)
        .filter((lid) => !(access.assignedLocIds || []).includes(lid))
        .map((lid) => ({ location_id: lid, mode: 'same' }));
    }

    const [masterRows] = await conn.execute(
      'SELECT * FROM commission_groups WHERE id = ? AND business_id = ? LIMIT 1',
      [groupId, businessId]
    );
    const masterRow = masterRows[0];

    // Mode A: Assign additional location(s) from the Edit popup
    if (editScopeRaw === 'assign_locations') {
      const sourceLocId = parseLocationIds([req.body?.source_location_id ?? req.query?.source_location_id])[0] || access.assignedLocIds?.[0] || null;
      let baseRow = masterRow;
      if (sourceLocId) {
        const [srcRows] = await conn.execute(
          `SELECT COALESCE(cgl_ov.commission_type, 'Fixed') AS commission_type,
                  COALESCE(cgl_ov.minimum_units, 0) AS minimum_units,
                  COALESCE(cgl_ov.minimum_order_amount, 0.00) AS minimum_order_amount,
                  COALESCE(cgl_ov.commission_value, 0.00) AS commission_value,
                  COALESCE(cgl_ov.status, 'Active') AS status
             FROM commission_groups cg
             LEFT JOIN commission_group_locations cgl_ov ON cgl_ov.commission_group_id = cg.id AND cgl_ov.location_id = ?
            WHERE cg.id = ?`,
          [sourceLocId, groupId]
        );
        if (srcRows.length > 0) baseRow = { ...masterRow, ...srcRows[0] };
      }
      const baseOv = buildCommissionGroupOverrideValues(req.body || {}, baseRow);
      if (!baseOv.ok) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: baseOv.message });
      }
      const normRes = normalizeCgAssignments(newLocationAssignments, baseRow);
      if (!normRes.ok) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: normRes.message });
      }
      if (normRes.assignments.length === 0) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: 'Select at least one unassigned location to add.' });
      }

      const activeNewLocs = normRes.assignments
        .filter((a) => (a.mode === 'custom' ? a.values.status : baseOv.values.status) === 'Active')
        .map((a) => a.location_id);
      if (activeNewLocs.length > 0) {
        const existingTargetIds = await loadGroupTargetIds(conn, businessId, groupId, masterRow.target_type);
        const conflictCheck = await verifyTargetAssignments(conn, {
          businessId,
          targetType: masterRow.target_type,
          targetIds: existingTargetIds,
          status: 'Active',
          excludeGroupId: groupId,
          locationIds: activeNewLocs,
        });
        if (!conflictCheck.ok) {
          await conn.rollback();
          conn.release();
          return res.status(conflictCheck.statusCode).json({ success: false, message: conflictCheck.message });
        }
      }

      const scopeRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'commission_group_locations',
        fkColumn: 'commission_group_id',
        businessId,
        entityId: groupId,
        targetLocationId: null,
        currentValues: baseOv.values,
        newLocationAssignments: normRes.assignments,
        allowedCols: COMMISSION_GROUP_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }
      await conn.commit();
      conn.release();

      const [group] = await hydrateGroupsForBusiness(db, businessId, [groupId], {
        locationId: sourceLocId || scopeRes.updatedLocationIds[0] || null,
      });
      return res.status(200).json({
        success: true,
        message: 'Commission group assigned to additional location(s) successfully.',
        updated_location_ids: scopeRes.updatedLocationIds,
        group,
      });
    }

    // Mode B: Single-location scoped edit
    const isSingleLocationEdit =
      editScopeRaw === 'location' ||
      ((explicitBodyLoc !== null || explicitQueryLoc !== null) && editScopeRaw !== 'master' && editScopeRaw !== 'all');

    if (isSingleLocationEdit) {
      if (!targetLocId) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: 'location_id is required for location edit.' });
      }
      const locCheck = await validateLocationIdsForBusiness(businessId, [targetLocId], {
        runner: conn,
        requireActive: false,
        user: req.user || null,
      });
      if (!locCheck.valid) {
        await conn.rollback();
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }

      const [prevRows] = await conn.execute(
        `SELECT COALESCE(cgl_ov.commission_type, 'Fixed') AS commission_type,
                COALESCE(cgl_ov.minimum_units, 0) AS minimum_units,
                COALESCE(cgl_ov.minimum_order_amount, 0.00) AS minimum_order_amount,
                COALESCE(cgl_ov.commission_value, 0.00) AS commission_value,
                COALESCE(cgl_ov.status, 'Active') AS status
           FROM commission_groups cg
           LEFT JOIN commission_group_locations cgl_ov ON cgl_ov.commission_group_id = cg.id AND cgl_ov.location_id = ?
          WHERE cg.id = ?`,
        [targetLocId, groupId]
      );
      const prevRow = { ...masterRow, ...(prevRows[0] || {}) };
      const ovRes = buildCommissionGroupOverrideValues(req.body || {}, prevRow);
      if (!ovRes.ok) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: ovRes.message });
      }
      const normRes = normalizeCgAssignments(newLocationAssignments, { ...prevRow, ...ovRes.values });
      if (!normRes.ok) {
        await conn.rollback();
        conn.release();
        return res.status(400).json({ success: false, message: normRes.message });
      }

      let activeTargetType = masterRow.target_type;
      let activeTargetIds = await loadGroupTargetIds(conn, businessId, groupId, activeTargetType);
      if (req.body?.update_master === true) {
        const parsedMaster = validateGroupInput({ ...masterRow, ...req.body, ...ovRes.values });
        if (!parsedMaster.ok) {
          await conn.rollback();
          conn.release();
          return res.status(400).json({ success: false, message: parsedMaster.message });
        }
        const vm = parsedMaster.value;
        activeTargetType = vm.target_type;
        activeTargetIds = vm.target_type === 'Product' ? vm.product_ids : vm.category_ids;
        await conn.execute(
          'UPDATE commission_groups SET name = ?, target_type = ? WHERE id = ? AND business_id = ?',
          [vm.name, vm.target_type, groupId, businessId]
        );
        await conn.execute('DELETE FROM commission_group_products WHERE business_id = ? AND commission_group_id = ?', [businessId, groupId]);
        await conn.execute('DELETE FROM commission_group_categories WHERE business_id = ? AND commission_group_id = ?', [businessId, groupId]);
        for (const tid of activeTargetIds) {
          await conn.execute(
            vm.target_type === 'Product'
              ? 'INSERT INTO commission_group_products (business_id, commission_group_id, product_id) VALUES (?, ?, ?)'
              : 'INSERT INTO commission_group_categories (business_id, commission_group_id, category_id) VALUES (?, ?, ?)',
            [businessId, groupId, tid]
          );
        }
      }

      const activeLocsToCheck = [];
      if (ovRes.values.status === 'Active') activeLocsToCheck.push(targetLocId);
      for (const a of normRes.assignments) {
        const aStatus = a.mode === 'custom' ? a.values.status : ovRes.values.status;
        if (aStatus === 'Active') activeLocsToCheck.push(a.location_id);
      }
      if (activeLocsToCheck.length > 0) {
        const conflictCheck = await verifyTargetAssignments(conn, {
          businessId,
          targetType: activeTargetType,
          targetIds: activeTargetIds,
          status: 'Active',
          excludeGroupId: groupId,
          locationIds: activeLocsToCheck,
        });
        if (!conflictCheck.ok) {
          await conn.rollback();
          conn.release();
          return res.status(conflictCheck.statusCode).json({ success: false, message: conflictCheck.message });
        }
      }

      const scopeRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'commission_group_locations',
        fkColumn: 'commission_group_id',
        businessId,
        entityId: groupId,
        targetLocationId: targetLocId,
        currentValues: ovRes.values,
        newLocationAssignments: normRes.assignments,
        allowedCols: COMMISSION_GROUP_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }

      await conn.commit();
      conn.release();

      const [group] = await hydrateGroupsForBusiness(db, businessId, [groupId], { locationId: targetLocId });
      return res.status(200).json({
        success: true,
        message: 'Commission group updated for selected location.',
        group,
      });
    }

    // Mode C: Full master update
    const parsed = validateGroupInput(req.body);
    if (!parsed.ok) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({ success: false, message: parsed.message });
    }
    const v = parsed.value;
    const targetIds = v.target_type === 'Product' ? v.product_ids : v.category_ids;

    let nextLocationIds = null;
    if (req.body.location_ids !== undefined || req.body.location_id !== undefined || req.body.locationId !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true });
      if (!locCheck.valid) {
        await conn.rollback();
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const oldLocIds = access.assignedLocIds || [];
    const effectiveLocIds = nextLocationIds || oldLocIds;

    const check = await verifyTargetAssignments(conn, {
      businessId,
      targetType: v.target_type,
      targetIds,
      status: v.status,
      excludeGroupId: groupId,
      locationIds: effectiveLocIds,
    });
    if (!check.ok) {
      await conn.rollback();
      conn.release();
      return res.status(check.statusCode).json({ success: false, message: check.message });
    }

    await conn.execute(
      `UPDATE commission_groups
          SET name = ?, target_type = ?
        WHERE id = ? AND business_id = ?`,
      [
        v.name,
        v.target_type,
        groupId,
        businessId,
      ]
    );

    if (nextLocationIds) {
      await syncEntityLocations(conn, 'commission_group_locations', 'commission_group_id', businessId, groupId, nextLocationIds);
    }
    const addedLocs = effectiveLocIds.filter((lid) => !oldLocIds.includes(lid));
    const locsToWriteOv = req.body?.apply_to_all_locations === true || effectiveLocIds.length === 1 ? effectiveLocIds : addedLocs;
    if (locsToWriteOv.length > 0) {
      await upsertEntityLocationOverrides(
        conn,
        'commission_group_locations',
        'commission_group_id',
        businessId,
        groupId,
        locsToWriteOv.map((lid) => ({
          location_id: lid,
          values: {
            commission_type: v.commission_type,
            minimum_units: v.minimum_units,
            minimum_order_amount: v.minimum_order_amount,
            commission_value: v.commission_value,
            status: v.status,
          },
        })),
        COMMISSION_GROUP_OVERRIDE_COLS
      );
    }

    await conn.execute(
      `DELETE FROM commission_group_products WHERE business_id = ? AND commission_group_id = ?`,
      [businessId, groupId]
    );
    await conn.execute(
      `DELETE FROM commission_group_categories WHERE business_id = ? AND commission_group_id = ?`,
      [businessId, groupId]
    );

    if (v.target_type === 'Product') {
      for (const pid of targetIds) {
        await conn.execute(
          `INSERT INTO commission_group_products (business_id, commission_group_id, product_id)
           VALUES (?, ?, ?)`,
          [businessId, groupId, pid]
        );
      }
    } else {
      for (const cid of targetIds) {
        await conn.execute(
          `INSERT INTO commission_group_categories (business_id, commission_group_id, category_id)
           VALUES (?, ?, ?)`,
          [businessId, groupId, cid]
        );
      }
    }

    await conn.commit();
    conn.release();

    const [group] = await hydrateGroupsForBusiness(db, businessId, [groupId]);
    return res.status(200).json({
      success: true,
      message: 'Commission group updated successfully.',
      group,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('salesCommission.updateGroup error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

async function updateGroupStatus(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = req.businessId;
    const groupId = parseInt(req.params.id, 10);
    const { status } = req.body || {};

    if (!groupId || !STATUSES.includes(status)) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Valid group id and status (Active/Inactive) required.' });
    }

    await conn.beginTransaction();
    const access = await authorizeCommissionGroup(groupId, businessId, req, conn);
    if (!access.found) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'Commission group not found.' });
    }
    if (!access.authorized) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Commission group is not assigned to the selected location.',
      });
    }

    const targetLocId = resolveTargetLocationIdFromReq(req);

    if (status === 'Active') {
      const targetType = access.row.target_type;
      const [mapped] = targetType === 'Product'
        ? await conn.execute(
            `SELECT product_id AS tid FROM commission_group_products WHERE business_id = ? AND commission_group_id = ?`,
            [businessId, groupId]
          )
        : await conn.execute(
            `SELECT category_id AS tid FROM commission_group_categories WHERE business_id = ? AND commission_group_id = ?`,
            [businessId, groupId]
          );
      const targetIds = mapped.map((m) => Number(m.tid));
      const check = await verifyTargetAssignments(conn, {
        businessId,
        targetType,
        targetIds,
        status: 'Active',
        excludeGroupId: groupId,
        locationIds: targetLocId ? [targetLocId] : access.assignedLocIds,
      });
      if (!check.ok) {
        await conn.rollback();
        conn.release();
        return res.status(check.statusCode).json({ success: false, message: check.message });
      }
    }

    if (targetLocId) {
      await upsertEntityLocationOverrides(
        conn,
        'commission_group_locations',
        'commission_group_id',
        businessId,
        groupId,
        [{ location_id: targetLocId, values: { status } }],
        COMMISSION_GROUP_OVERRIDE_COLS
      );
    } else {
      await conn.execute(
        `UPDATE commission_group_locations SET status = ? WHERE commission_group_id = ? AND business_id = ?`,
        [status, groupId, businessId]
      );
    }
    await conn.commit();
    conn.release();

    const [group] = await hydrateGroupsForBusiness(db, businessId, [groupId], { locationId: targetLocId });
    return res.status(200).json({
      success: true,
      message: `Commission group marked ${status}.`,
      group,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('salesCommission.updateGroupStatus error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

async function deleteGroup(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = req.businessId;
    const groupId = parseInt(req.params.id, 10);
    if (!groupId) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid commission group id.' });
    }

    await conn.beginTransaction();
    const access = await authorizeCommissionGroup(groupId, businessId, req, conn);
    if (!access.found) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'Commission group not found.' });
    }
    if (!access.authorized) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Commission group is not assigned to the selected location.',
      });
    }

    await conn.execute(
      `DELETE FROM commission_group_products WHERE business_id = ? AND commission_group_id = ?`,
      [businessId, groupId]
    );
    await conn.execute(
      `DELETE FROM commission_group_categories WHERE business_id = ? AND commission_group_id = ?`,
      [businessId, groupId]
    );
    await conn.execute(
      `DELETE FROM commission_group_locations WHERE business_id = ? AND commission_group_id = ?`,
      [businessId, groupId]
    );
    await conn.execute(
      `UPDATE commission_groups SET is_deleted = 1 WHERE id = ? AND business_id = ?`,
      [groupId, businessId]
    );
    await conn.commit();
    conn.release();

    return res.status(200).json({
      success: true,
      message: 'Commission group deleted successfully.',
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('salesCommission.deleteGroup error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. POS Staff Commission Reporting (Refund-Agnostic Immutable Ledger)
// ─────────────────────────────────────────────────────────────────────────────

async function getStaffCommissionSummary(req, res) {
  try {
    const businessId = req.businessId;
    const { start_date, end_date } = req.query;
    const { startBound, endBound } = parseDateBounds(start_date, end_date);
    const singleLocId = await resolveSingleConfigLocationId(req, businessId);

    const isCommissionEnabled = await isCommissionEnabledInDb(db, businessId, singleLocId).catch(() => false);

    const reqLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const ulOvJoin = reqLocId
      ? {
          joinSql: 'LEFT JOIN user_locations ul_ov ON ul_ov.user_id = u.id AND ul_ov.location_id = ?',
          params: [reqLocId],
        }
      : buildDefaultOverrideJoinSql('user_locations', 'user_id', 'u', 'ul_ov', req);

    let staffWhereLoc = '';
    const staffParams = [...ulOvJoin.params, businessId];
    if (req.locationScope) {
      const jf = buildJunctionLocationFilterSql('user_locations', 'user_id', 'u', req);
      staffWhereLoc = ` AND (u.role = 'Admin' OR ${jf.clause})`;
      staffParams.push(...jf.params);
    }

    const [staffUsers] = await db.execute(
      `SELECT u.id, u.username, u.role,
              CASE WHEN u.role = 'Admin' THEN COALESCE(b.status, 'Active') ELSE COALESCE(ul_ov.status, 'Active') END AS status,
              ul_ov.sales_commission_percentage AS sales_commission_percentage,
              COALESCE(ul_ov.commission_mode, 'none') AS commission_mode
         FROM users u
         ${ulOvJoin.joinSql}
         LEFT JOIN businesses b ON b.business_id = u.business_id
        WHERE u.business_id = ?${staffWhereLoc}
        ORDER BY u.role = 'Admin' DESC, u.username ASC`,
      staffParams
    );

    const groupsByUser = new Map();
    if (staffUsers.length > 0) {
      try {
        const groupLocClause = req.locationScope
          ? buildJunctionLocationFilterSql('commission_group_locations', 'commission_group_id', 'cg', req)
          : { clause: '1 = 1', params: [] };
        const cglOvJoin = reqLocId
          ? {
              joinSql: 'LEFT JOIN commission_group_locations cgl_ov ON cgl_ov.commission_group_id = cg.id AND cgl_ov.location_id = ?',
              params: [reqLocId],
            }
          : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl_ov', req);
        const [ucgRows] = await db.execute(
          `SELECT ucg.user_id, cg.id, cg.name, cg.target_type,
                  COALESCE(cgl_ov.commission_type, 'Fixed') AS commission_type,
                  COALESCE(cgl_ov.minimum_units, 0) AS minimum_units,
                  COALESCE(cgl_ov.minimum_order_amount, 0.00) AS minimum_order_amount,
                  COALESCE(cgl_ov.commission_value, 0.00) AS commission_value
             FROM user_commission_groups ucg
             INNER JOIN commission_groups cg ON cg.id = ucg.commission_group_id
             ${cglOvJoin.joinSql}
            WHERE ucg.business_id = ?
              AND cg.business_id = ?
              AND cg.is_deleted = 0
              AND ${groupLocClause.clause}
            ORDER BY cg.name ASC`,
          [...cglOvJoin.params, businessId, businessId, ...groupLocClause.params]
        );
        for (const r of ucgRows) {
          const uid = Number(r.user_id);
          if (!groupsByUser.has(uid)) groupsByUser.set(uid, []);
          groupsByUser.get(uid).push({
            id: Number(r.id),
            name: r.name,
            target_type: r.target_type,
            commission_type: r.commission_type,
            minimum_units: Number(r.minimum_units || 0),
            minimum_amount: round2(r.minimum_order_amount),
            commission_value: round2(r.commission_value),
          });
        }
      } catch (err) {
        if (err && err.code !== 'ER_NO_SUCH_TABLE') throw err;
      }
    }

    const orderLocFilter = req.locationScope
      ? buildLocationFilterSql('o.location_id', req)
      : { clause: '1 = 1', params: [] };
    const dateClauses = [orderLocFilter.clause];
    const ledgerParams = [businessId, ...orderLocFilter.params];
    if (startBound) {
      dateClauses.push('o.created_at >= ?');
      ledgerParams.push(startBound);
    }
    if (endBound) {
      dateClauses.push('o.created_at <= ?');
      ledgerParams.push(endBound);
    }
    const dateSql = dateClauses.length > 0 ? `AND ${dateClauses.join(' AND ')}` : '';

    // Strictly Completed orders ONLY; never excludes refunded orders (refund_status)
    const [aggRows] = await db.execute(
      `SELECT oc.user_id,
              COUNT(DISTINCT oc.order_id) AS order_count,
              COALESCE(SUM(CASE WHEN oc.rule_source IN ('product_group', 'category_group')
                                THEN oc.commission_amount ELSE 0 END), 0) AS product_based_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'product_group'
                                THEN oc.commission_amount ELSE 0 END), 0) AS product_group_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'category_group'
                                THEN oc.commission_amount ELSE 0 END), 0) AS category_group_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'staff_user'
                                THEN oc.commission_amount ELSE 0 END), 0) AS user_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'business_config'
                                THEN oc.commission_amount ELSE 0 END), 0) AS business_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'business_config' AND oc.commission_type = 'Fixed'
                                THEN oc.commission_amount ELSE 0 END), 0) AS fixed_amount_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source IN ('staff_user', 'business_config') AND oc.commission_type = 'Percentage'
                                THEN oc.commission_amount ELSE 0 END), 0) AS percentage_based_commission_earned,
              COALESCE(SUM(oc.commission_amount), 0) AS total_commission_amount
         FROM order_commissions oc
         INNER JOIN orders o
           ON o.id = oc.order_id
          AND o.business_id = oc.business_id
        WHERE oc.business_id = ?
          AND o.order_status = 'Completed'
          ${dateSql}
        GROUP BY oc.user_id`,
      ledgerParams
    );

    const byUser = new Map();
    for (const row of aggRows) {
      if (row.user_id != null) {
        byUser.set(Number(row.user_id), row);
      }
    }

    const staff = staffUsers.map((u) => {
      const agg = byUser.get(Number(u.id));
      const productBased = round2(agg?.product_based_commission_earned || 0);
      const productGroupEarned = round2(agg?.product_group_commission_earned || 0);
      const categoryGroupEarned = round2(agg?.category_group_commission_earned || 0);
      const userCommissionEarned = round2(agg?.user_commission_earned || 0);
      const businessCommissionEarned = round2(agg?.business_commission_earned || 0);
      const fixedAmount = round2(agg?.fixed_amount_commission_earned || 0);
      const percentageBased = round2(agg?.percentage_based_commission_earned || 0);
      const totalCommission = round2(agg?.total_commission_amount || 0);
      const assignedGroups = groupsByUser.get(Number(u.id)) || [];

      return {
        user_id: Number(u.id),
        username: u.username,
        role: u.role,
        status: u.status,
        commission_mode: u.commission_mode || (u.sales_commission_percentage != null ? 'user' : 'none'),
        sales_commission_percentage:
          u.sales_commission_percentage != null ? round2(u.sales_commission_percentage) : null,
        commission_group_ids: assignedGroups.map((g) => g.id),
        commission_groups: assignedGroups,
        order_count: Number(agg?.order_count || 0),
        product_based_commission_earned: productBased,
        product_group_commission_earned: productGroupEarned,
        category_group_commission_earned: categoryGroupEarned,
        group_commission_earned: productBased,
        user_commission_earned: userCommissionEarned,
        business_commission_earned: businessCommissionEarned,
        fixed_amount_commission_earned: fixedAmount,
        percentage_based_commission_earned: percentageBased,
        total_commission_amount: totalCommission,
      };
    });

    const businessTotal = round2(
      staff.reduce((sum, s) => sum + s.total_commission_amount, 0)
    );

    return res.status(200).json({
      success: true,
      business_id: businessId,
      is_commission_enabled: isCommissionEnabled,
      sales_commission_enabled: isCommissionEnabled,
      total_commission_amount: businessTotal,
      staff,
    });
  } catch (error) {
    console.error('salesCommission.getStaffCommissionSummary error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

async function getStaffCommissionDetails(req, res) {
  try {
    const businessId = req.businessId;
    const userId = parseInt(req.params.userId, 10);
    if (!userId) {
      return res.status(400).json({ success: false, message: 'Invalid user ID.' });
    }

    const reqLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const ulOvJoin = reqLocId
      ? {
          joinSql: 'LEFT JOIN user_locations ul_ov ON ul_ov.user_id = u.id AND ul_ov.location_id = ?',
          params: [reqLocId],
        }
      : buildDefaultOverrideJoinSql('user_locations', 'user_id', 'u', 'ul_ov', req);
    const [userRows] = await db.execute(
      `SELECT u.id, u.username, u.role,
              CASE WHEN u.role = 'Admin' THEN COALESCE(b.status, 'Active') ELSE COALESCE(ul_ov.status, 'Active') END AS status,
              ul_ov.sales_commission_percentage AS sales_commission_percentage,
              COALESCE(ul_ov.commission_mode, 'none') AS commission_mode
         FROM users u
         ${ulOvJoin.joinSql}
         LEFT JOIN businesses b ON b.business_id = u.business_id
        WHERE u.id = ? AND u.business_id = ? LIMIT 1`,
      [...ulOvJoin.params, userId, businessId]
    );
    if (userRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Staff member not found.' });
    }

    const staffMember = userRows[0];
    if (req.locationScope && staffMember.role !== 'Admin') {
      const assignedLocs = await getEntityLocationIds(db, 'user_locations', 'user_id', staffMember.id);
      const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : [];
      const ok = req.locationScope === 'all'
        ? (assignedLocs.length === 0 || assignedLocs.some((lid) => allowed.includes(lid)))
        : (assignedLocs.length === 0 || assignedLocs.includes(Number(req.locationId)));
      if (!ok) {
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Staff member is not assigned to the selected location.',
        });
      }
    }

    let assignedGroups = [];
    try {
      const groupLocClause = req.locationScope
        ? buildJunctionLocationFilterSql('commission_group_locations', 'commission_group_id', 'cg', req)
        : { clause: '1 = 1', params: [] };
      const cglOvJoin = reqLocId
        ? {
            joinSql: 'LEFT JOIN commission_group_locations cgl_ov ON cgl_ov.commission_group_id = cg.id AND cgl_ov.location_id = ?',
            params: [reqLocId],
          }
        : buildDefaultOverrideJoinSql('commission_group_locations', 'commission_group_id', 'cg', 'cgl_ov', req);
      const [gRows] = await db.execute(
        `SELECT cg.id, cg.name, cg.target_type,
                COALESCE(cgl_ov.commission_type, 'Fixed') AS commission_type,
                COALESCE(cgl_ov.minimum_units, 0) AS minimum_units,
                COALESCE(cgl_ov.minimum_order_amount, 0.00) AS minimum_order_amount,
                COALESCE(cgl_ov.commission_value, 0.00) AS commission_value
           FROM user_commission_groups ucg
           INNER JOIN commission_groups cg ON cg.id = ucg.commission_group_id
           ${cglOvJoin.joinSql}
          WHERE ucg.business_id = ? AND ucg.user_id = ? AND cg.business_id = ? AND cg.is_deleted = 0
            AND ${groupLocClause.clause}
          ORDER BY cg.name ASC`,
        [...cglOvJoin.params, businessId, userId, businessId, ...groupLocClause.params]
      );
      assignedGroups = gRows.map((g) => ({
        id: Number(g.id),
        name: g.name,
        target_type: g.target_type,
        commission_type: g.commission_type,
        minimum_units: Number(g.minimum_units || 0),
        minimum_amount: round2(g.minimum_order_amount),
        commission_value: round2(g.commission_value),
      }));
    } catch (err) {
      if (err && err.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    const { start_date, end_date } = req.query;
    const { startBound, endBound } = parseDateBounds(start_date, end_date);

    const orderLocFilter = req.locationScope
      ? buildLocationFilterSql('o.location_id', req)
      : { clause: '1 = 1', params: [] };
    const dateClauses = [orderLocFilter.clause];
    const params = [businessId, userId, ...orderLocFilter.params];
    if (startBound) {
      dateClauses.push('o.created_at >= ?');
      params.push(startBound);
    }
    if (endBound) {
      dateClauses.push('o.created_at <= ?');
      params.push(endBound);
    }
    const dateSql = dateClauses.length > 0 ? `AND ${dateClauses.join(' AND ')}` : '';

    const [summaryRows] = await db.execute(
      `SELECT COUNT(DISTINCT oc.order_id) AS order_count,
              COALESCE(SUM(CASE WHEN oc.rule_source IN ('product_group', 'category_group')
                                THEN oc.commission_amount ELSE 0 END), 0) AS product_based_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'product_group'
                                THEN oc.commission_amount ELSE 0 END), 0) AS product_group_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'category_group'
                                THEN oc.commission_amount ELSE 0 END), 0) AS category_group_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'staff_user'
                                THEN oc.commission_amount ELSE 0 END), 0) AS user_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'business_config'
                                THEN oc.commission_amount ELSE 0 END), 0) AS business_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source = 'business_config' AND oc.commission_type = 'Fixed'
                                THEN oc.commission_amount ELSE 0 END), 0) AS fixed_amount_commission_earned,
              COALESCE(SUM(CASE WHEN oc.rule_source IN ('staff_user', 'business_config') AND oc.commission_type = 'Percentage'
                                THEN oc.commission_amount ELSE 0 END), 0) AS percentage_based_commission_earned,
              COALESCE(SUM(oc.commission_amount), 0) AS total_commission_earned
         FROM order_commissions oc
         INNER JOIN orders o
           ON o.id = oc.order_id
          AND o.business_id = oc.business_id
        WHERE oc.business_id = ?
          AND oc.user_id = ?
          AND o.order_status = 'Completed'
          ${dateSql}`,
      params
    );

    const s = summaryRows[0] || {};
    const productBased = round2(s.product_based_commission_earned || 0);
    const productGroupEarned = round2(s.product_group_commission_earned || 0);
    const categoryGroupEarned = round2(s.category_group_commission_earned || 0);
    const userCommissionEarned = round2(s.user_commission_earned || 0);
    const businessCommissionEarned = round2(s.business_commission_earned || 0);
    const fixedAmount = round2(s.fixed_amount_commission_earned || 0);
    const percentageBased = round2(s.percentage_based_commission_earned || 0);
    const totalEarned = round2(s.total_commission_earned || 0);

    const [entries] = await db.execute(
      `SELECT oc.id,
              oc.order_id,
              o.order_number,
              o.order_type,
              o.grand_total AS order_grand_total,
              o.refund_status,
              oc.product_id,
              oc.product_name,
              oc.category_id,
              oc.category_name,
              oc.commission_group_id,
              oc.group_name,
              oc.rule_source,
              oc.commission_type,
              oc.minimum_order_amount,
              oc.minimum_units,
              oc.configured_value,
              oc.eligible_units,
              oc.eligible_amount,
              oc.commission_amount,
              o.created_at
         FROM order_commissions oc
         INNER JOIN orders o
           ON o.id = oc.order_id
          AND o.business_id = oc.business_id
        WHERE oc.business_id = ?
          AND oc.user_id = ?
          AND o.order_status = 'Completed'
          ${dateSql}
        ORDER BY o.created_at DESC, oc.id DESC
        LIMIT 100`,
      params
    );

    return res.status(200).json({
      success: true,
      staff: {
        user_id: Number(staffMember.id),
        username: staffMember.username,
        role: staffMember.role,
        status: staffMember.status,
        commission_mode:
          staffMember.commission_mode ||
          (staffMember.sales_commission_percentage != null ? 'user' : 'none'),
        sales_commission_percentage:
          staffMember.sales_commission_percentage != null
            ? round2(staffMember.sales_commission_percentage)
            : null,
        commission_group_ids: assignedGroups.map((g) => g.id),
        commission_groups: assignedGroups,
      },
      summary: {
        order_count: Number(s.order_count || 0),
        product_based_commission_earned: productBased,
        product_group_commission_earned: productGroupEarned,
        category_group_commission_earned: categoryGroupEarned,
        group_commission_earned: productBased,
        user_commission_earned: userCommissionEarned,
        business_commission_earned: businessCommissionEarned,
        fixed_amount_commission_earned: fixedAmount,
        percentage_based_commission_earned: percentageBased,
        total_commission_earned: totalEarned,
      },
      entries: entries.map((e) => ({
        ...e,
        order_grand_total: round2(e.order_grand_total),
        minimum_order_amount: round2(e.minimum_order_amount),
        minimum_units: Number(e.minimum_units || 0),
        configured_value: round2(e.configured_value),
        eligible_units: Number(e.eligible_units || 0),
        eligible_amount: round2(e.eligible_amount),
        commission_amount: round2(e.commission_amount),
      })),
    });
  } catch (error) {
    console.error('salesCommission.getStaffCommissionDetails error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

module.exports = {
  getConfig,
  upsertConfig,
  listGroups,
  createGroup,
  updateGroup,
  updateGroupStatus,
  deleteGroup,
  getStaffCommissionSummary,
  getStaffCommissionDetails,
};
