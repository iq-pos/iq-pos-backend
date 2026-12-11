const db = require('../config/db');
const {
  resolveWriteLocationIds,
  validateLocationIdsForBusiness,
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
} = require('../utils/locationValidator');

const PRINTER_GROUP_OVERRIDE_COLS = ['assignment_type', 'category_ids', 'product_ids'];

function resolveBusinessId(req) {
  if (req.businessId && String(req.businessId).trim()) {
    return String(req.businessId).trim();
  }
  if (req.query && req.query.business_id && String(req.query.business_id).trim()) {
    return String(req.query.business_id).trim();
  }
  if (req.headers && req.headers['x-business-id'] && String(req.headers['x-business-id']).trim()) {
    return String(req.headers['x-business-id']).trim();
  }
  if (req.user && req.user.business_id && String(req.user.business_id).trim()) {
    return String(req.user.business_id).trim();
  }
  if (req.body && req.body.business_id && String(req.body.business_id).trim()) {
    return String(req.body.business_id).trim();
  }
  const authHeader = (req.headers && req.headers.authorization) || '';
  if (authHeader.startsWith('Bearer ')) {
    try {
      const jwt = require('jsonwebtoken');
      const payload = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
      if (payload && payload.business_id) {
        return String(payload.business_id).trim();
      }
    } catch (_) {}
  }
  return null;
}

function parseIdArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((x) => parseInt(x, 10)).filter((x) => !isNaN(x) && x > 0);
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((x) => parseInt(x, 10)).filter((x) => !isNaN(x) && x > 0);
      }
    } catch (_) {
      // Comma-separated fallback
      return raw
        .split(',')
        .map((x) => parseInt(x.trim(), 10))
        .filter((x) => !isNaN(x) && x > 0);
    }
  }
  return [];
}

async function authorizePrinterGroup(groupId, businessId, req) {
  const [rows] = await db.execute(
    'SELECT * FROM printer_groups WHERE id = ? AND business_id = ?',
    [groupId, businessId]
  );
  if (rows.length === 0) return { found: false, authorized: false, row: null };
  const row = rows[0];
  if (!req || !req.locationScope) return { found: true, authorized: true, row };

  const assignedIds = await getEntityLocationIds(
    db,
    'printer_group_locations',
    'printer_group_id',
    row.id
  );
  if (assignedIds.length === 0) {
    return { found: true, authorized: req.user?.role !== 'Staff', row };
  }
  if (req.locationScope === 'all') {
    const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : [];
    return { found: true, authorized: assignedIds.some((lid) => allowed.includes(lid)), row };
  }
  return { found: true, authorized: assignedIds.includes(Number(req.locationId)), row };
}

/**
 * GET /api/printer-groups
 * Returns all printer groups for the business, enriched with item counts and names.
 */
async function getPrinterGroups(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to fetch printer groups.',
      });
    }

    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const singleLoc = Boolean(readLocId);
    const locFilter = req.locationScope
      ? buildJunctionLocationFilterSql('printer_group_locations', 'printer_group_id', 'pg', req)
      : { clause: '1 = 1', params: [] };

    const ovJoin = singleLoc
      ? {
          joinSql: ' LEFT JOIN printer_group_locations pgl_ov ON pgl_ov.printer_group_id = pg.id AND pgl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('printer_group_locations', 'printer_group_id', 'pg', 'pgl_ov', req);
    const selectFields = `pg.id, pg.business_id, pg.name, pg.description, pg.created_at,
         GREATEST(pg.updated_at, COALESCE(pgl_ov.updated_at, pg.updated_at)) AS updated_at,
         COALESCE(pgl_ov.assignment_type, 'Category') AS assignment_type,
         pgl_ov.category_ids AS category_ids,
         pgl_ov.product_ids AS product_ids`;
    const queryParams = [...ovJoin.params, businessId, ...locFilter.params];

    let [rows] = await db.execute(
      `SELECT ${selectFields}
         FROM printer_groups pg
         ${ovJoin.joinSql}
        WHERE pg.business_id = ?
          AND ${locFilter.clause}
        ORDER BY pg.id DESC`,
      queryParams
    );

    const rowIds = rows.map((r) => r.id);
    const [locMap, ovMap] = await Promise.all([
      hydrateLocationsMap('printer_group_locations', 'printer_group_id', rowIds, db),
      hydrateLocationOverridesMap('printer_group_locations', 'printer_group_id', rowIds, PRINTER_GROUP_OVERRIDE_COLS, db),
    ]);

    // Fetch all categories and products for name lookups
    const [allCategories] = await db.execute(
      'SELECT id, name FROM categories WHERE business_id = ? ORDER BY name ASC',
      [businessId]
    );
    const categoryMap = new Map();
    allCategories.forEach((c) => categoryMap.set(c.id, c.name));

    const [allProducts] = await db.execute(
      'SELECT id, name FROM products WHERE business_id = ? ORDER BY name ASC',
      [businessId]
    );
    const productMap = new Map();
    allProducts.forEach((p) => productMap.set(p.id, p.name));

    const printerGroups = rows.map((row) => {
      const categoryIds = parseIdArray(row.category_ids);
      const productIds = parseIdArray(row.product_ids);

      const categoryNames = categoryIds
        .map((id) => categoryMap.get(id))
        .filter(Boolean);
      const productNames = productIds
        .map((id) => productMap.get(id))
        .filter(Boolean);
      const locs = locMap.get(Number(row.id)) || [];
      const overrides = (ovMap.get(Number(row.id)) || []).map((ov) => ({
        ...ov,
        category_ids: parseIdArray(ov.category_ids),
        product_ids: parseIdArray(ov.product_ids),
      }));

      return {
        id: row.id,
        business_id: row.business_id,
        location_id: readLocId || locs[0]?.id || null,
        location_ids: locs.map((l) => l.id),
        locations: locs,
        location_overrides: overrides,
        name: row.name,
        assignment_type: row.assignment_type || 'Category',
        category_ids: categoryIds,
        product_ids: productIds,
        category_names: categoryNames,
        product_names: productNames,
        category_count: categoryIds.length,
        product_count: productIds.length,
        description: row.description || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
      };
    });

    return res.status(200).json({
      success: true,
      printer_groups: printerGroups,
      groups: printerGroups,
    });
  } catch (error) {
    console.error('getPrinterGroups error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve printer groups.',
      error: error.message,
    });
  }
}

/**
 * GET /api/printer-groups/:id
 */
async function getPrinterGroupById(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }
    const { id } = req.params;

    const access = await authorizePrinterGroup(id, businessId, req);
    if (!access.found) {
      return res.status(404).json({
        success: false,
        message: 'Printer group not found.',
      });
    }
    if (!access.authorized) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Printer group is not assigned to the selected location.',
      });
    }

    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    let row = access.row;
    const ovJoin = readLocId
      ? {
          joinSql: 'LEFT JOIN printer_group_locations pgl_ov ON pgl_ov.printer_group_id = pg.id AND pgl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('printer_group_locations', 'printer_group_id', 'pg', 'pgl_ov', req);
    const [ovRows] = await db.execute(
      `SELECT COALESCE(pgl_ov.assignment_type, 'Category') AS assignment_type,
              pgl_ov.category_ids AS category_ids,
              pgl_ov.product_ids AS product_ids
         FROM printer_groups pg
         ${ovJoin.joinSql}
        WHERE pg.id = ?`,
      [...ovJoin.params, id]
    );
    if (ovRows.length > 0) row = { ...row, ...ovRows[0] };
    const [locMap, ovMap] = await Promise.all([
      hydrateLocationsMap('printer_group_locations', 'printer_group_id', [row.id], db),
      hydrateLocationOverridesMap('printer_group_locations', 'printer_group_id', [row.id], PRINTER_GROUP_OVERRIDE_COLS, db),
    ]);
    const locs = locMap.get(Number(row.id)) || [];
    const overrides = (ovMap.get(Number(row.id)) || []).map((ov) => ({
      ...ov,
      category_ids: parseIdArray(ov.category_ids),
      product_ids: parseIdArray(ov.product_ids),
    }));
    const categoryIds = parseIdArray(row.category_ids);
    const productIds = parseIdArray(row.product_ids);

    return res.status(200).json({
      success: true,
      printer_group: {
        id: row.id,
        business_id: row.business_id,
        location_id: readLocId || locs[0]?.id || null,
        location_ids: locs.map((l) => l.id),
        locations: locs,
        location_overrides: overrides,
        name: row.name,
        assignment_type: row.assignment_type || 'Category',
        category_ids: categoryIds,
        product_ids: productIds,
        description: row.description || null,
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
    });
  } catch (error) {
    console.error('getPrinterGroupById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve printer group.',
      error: error.message,
    });
  }
}

/**
 * POST /api/printer-groups
 */
async function addPrinterGroup(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }

    const { name, assignment_type, category_ids, product_ids, description } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Printer group name is required.',
      });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const writeLocationIds = locCheck.locationIds;

    const trimmedName = String(name).trim();
    const type = assignment_type === 'Product' ? 'Product' : 'Category';

    const cleanCategoryIds = type === 'Category' ? parseIdArray(category_ids) : [];
    const cleanProductIds = type === 'Product' ? parseIdArray(product_ids) : [];

    const [result] = await db.execute(
      `INSERT INTO printer_groups (business_id, name, description)
       VALUES (?, ?, ?)`,
      [
        businessId,
        trimmedName,
        description ? String(description).trim() : null,
      ]
    );

    const newId = result.insertId;
    const initOvValues = {
      assignment_type: type,
      category_ids: JSON.stringify(cleanCategoryIds),
      product_ids: JSON.stringify(cleanProductIds),
    };
    await upsertEntityLocationOverrides(
      db,
      'printer_group_locations',
      'printer_group_id',
      businessId,
      newId,
      writeLocationIds.map((lid) => ({ location_id: lid, values: initOvValues })),
      PRINTER_GROUP_OVERRIDE_COLS
    );

    const [[newRows], locMap, ovMap] = await Promise.all([
      db.execute(`SELECT * FROM printer_groups WHERE id = ? AND business_id = ?`, [newId, businessId]),
      hydrateLocationsMap('printer_group_locations', 'printer_group_id', [newId], db),
      hydrateLocationOverridesMap('printer_group_locations', 'printer_group_id', [newId], PRINTER_GROUP_OVERRIDE_COLS, db),
    ]);
    const locs = locMap.get(Number(newId)) || [];
    const overrides = (ovMap.get(Number(newId)) || []).map((ov) => ({
      ...ov,
      category_ids: parseIdArray(ov.category_ids),
      product_ids: parseIdArray(ov.product_ids),
    }));

    return res.status(201).json({
      success: true,
      message: 'Printer group created successfully.',
      printer_group: {
        id: newRows[0].id,
        business_id: newRows[0].business_id,
        location_id: locs[0]?.id || writeLocationIds[0],
        location_ids: locs.map((l) => l.id),
        locations: locs,
        location_overrides: overrides,
        name: newRows[0].name,
        assignment_type: type,
        category_ids: cleanCategoryIds,
        product_ids: cleanProductIds,
        description: newRows[0].description,
        created_at: newRows[0].created_at,
        updated_at: newRows[0].updated_at,
      },
    });
  } catch (error) {
    console.error('addPrinterGroup error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create printer group.',
      error: error.message,
    });
  }
}

/**
 * Builds override payload for a printer group location row from request/custom input.
 */
function buildPrinterGroupOverrideValues(input = {}, baseRow = {}) {
  const rawType = input.assignment_type !== undefined ? input.assignment_type : baseRow.assignment_type;
  const type = rawType === 'Product' ? 'Product' : 'Category';
  const cleanCategoryIds =
    type === 'Category'
      ? parseIdArray(input.category_ids !== undefined ? input.category_ids : baseRow.category_ids)
      : [];
  const cleanProductIds =
    type === 'Product'
      ? parseIdArray(input.product_ids !== undefined ? input.product_ids : baseRow.product_ids)
      : [];
  return {
    type,
    cleanCategoryIds,
    cleanProductIds,
    values: {
      assignment_type: type,
      category_ids: JSON.stringify(cleanCategoryIds),
      product_ids: JSON.stringify(cleanProductIds),
    },
  };
}

/**
 * Formats an updated/created printer group response hydrated with locations & overrides.
 */
async function buildFormattedPrinterGroup(groupId, businessId, readLocId = null) {
  const ovJoin = readLocId
    ? {
        joinSql: 'LEFT JOIN printer_group_locations pgl_ov ON pgl_ov.printer_group_id = pg.id AND pgl_ov.location_id = ?',
        params: [readLocId],
      }
    : buildDefaultOverrideJoinSql('printer_group_locations', 'printer_group_id', 'pg', 'pgl_ov', {});
  const [[pgRows], locMap, ovMap] = await Promise.all([
    db.execute(
      `SELECT pg.id, pg.business_id, pg.name, pg.description, pg.created_at,
              GREATEST(pg.updated_at, COALESCE(pgl_ov.updated_at, pg.updated_at)) AS updated_at,
              COALESCE(pgl_ov.assignment_type, 'Category') AS assignment_type,
              pgl_ov.category_ids AS category_ids,
              pgl_ov.product_ids AS product_ids
         FROM printer_groups pg
         ${ovJoin.joinSql}
        WHERE pg.id = ? AND pg.business_id = ?`,
      [...ovJoin.params, groupId, businessId]
    ),
    hydrateLocationsMap('printer_group_locations', 'printer_group_id', [groupId], db),
    hydrateLocationOverridesMap('printer_group_locations', 'printer_group_id', [groupId], PRINTER_GROUP_OVERRIDE_COLS, db),
  ]);
  const r = pgRows[0];
  if (!r) return null;
  const locs = locMap.get(Number(groupId)) || [];
  const overrides = (ovMap.get(Number(groupId)) || []).map((ov) => ({
    ...ov,
    category_ids: parseIdArray(ov.category_ids),
    product_ids: parseIdArray(ov.product_ids),
  }));
  return {
    id: r.id,
    business_id: r.business_id,
    location_id: readLocId || locs[0]?.id || null,
    location_ids: locs.map((l) => l.id),
    locations: locs,
    location_overrides: overrides,
    name: r.name,
    assignment_type: r.assignment_type || 'Category',
    category_ids: parseIdArray(r.category_ids),
    product_ids: parseIdArray(r.product_ids),
    description: r.description,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

/**
 * PUT /api/printer-groups/:id
 */
async function updatePrinterGroup(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }
    const { id } = req.params;
    const { name, assignment_type, category_ids, product_ids, description } = req.body;

    const access = await authorizePrinterGroup(id, businessId, req);
    if (!access.found) {
      return res.status(404).json({
        success: false,
        message: 'Printer group not found or belongs to another business.',
      });
    }
    if (!access.authorized) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Printer group is not assigned to the selected location.',
      });
    }
    const existingRow = access.row;
    const oldLocIds = access.assignedLocIds || [];
    const editScopeRaw = String(req.body?.edit_scope || '').trim().toLowerCase();
    const explicitBodyLoc = req.body?.location_id !== undefined ? parseLocationIds([req.body.location_id])[0] || null : null;
    const explicitQueryLoc = req.query?.location_id !== undefined ? parseLocationIds([req.query.location_id])[0] || null : null;
    const targetLocId = explicitBodyLoc || explicitQueryLoc || resolveTargetLocationIdFromReq(req);
    let newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);
    if (editScopeRaw === 'assign_locations' && newLocationAssignments.length === 0 && Array.isArray(req.body?.location_ids)) {
      newLocationAssignments = parseLocationIds(req.body.location_ids)
        .filter((lid) => !oldLocIds.includes(lid))
        .map((lid) => ({ location_id: lid, mode: 'same' }));
    }

    const normalizePgAssignments = (rawList, fallbackRow) =>
      rawList.map((item) => {
        const mode = String(item?.mode || 'same').toLowerCase();
        if (mode === 'custom' || mode === 'another') {
          return {
            location_id: item.location_id,
            mode: 'custom',
            values: buildPrinterGroupOverrideValues(item.values || {}, fallbackRow).values,
          };
        }
        return { location_id: item.location_id, mode: 'same' };
      });

    // Mode A: Assign additional location(s)
    if (editScopeRaw === 'assign_locations') {
      const sourceLocId = parseLocationIds([req.body?.source_location_id ?? req.query?.source_location_id])[0] || oldLocIds[0] || null;
      let baseRow = existingRow;
      if (sourceLocId) {
        const [srcRows] = await db.execute(
          `SELECT COALESCE(pgl_ov.assignment_type, 'Category') AS assignment_type,
                  pgl_ov.category_ids AS category_ids,
                  pgl_ov.product_ids AS product_ids
             FROM printer_groups pg
             LEFT JOIN printer_group_locations pgl_ov ON pgl_ov.printer_group_id = pg.id AND pgl_ov.location_id = ?
            WHERE pg.id = ?`,
          [sourceLocId, id]
        );
        if (srcRows.length > 0) baseRow = { ...existingRow, ...srcRows[0] };
      }
      const baseOv = buildPrinterGroupOverrideValues(req.body || {}, baseRow);
      const normAssignments = normalizePgAssignments(newLocationAssignments, baseRow);
      if (normAssignments.length === 0) {
        return res.status(400).json({ success: false, message: 'Select at least one unassigned location to add.' });
      }
      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'printer_group_locations',
        fkColumn: 'printer_group_id',
        businessId,
        entityId: id,
        targetLocationId: null,
        currentValues: baseOv.values,
        newLocationAssignments: normAssignments,
        allowedCols: PRINTER_GROUP_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }
      return res.status(200).json({
        success: true,
        message: 'Printer group assigned to location(s) successfully.',
        updated_location_ids: scopeRes.updatedLocationIds,
        printer_group: await buildFormattedPrinterGroup(id, businessId, sourceLocId || scopeRes.updatedLocationIds[0] || null),
      });
    }

    // Mode B: Single-location scoped edit
    const isSingleLocationEdit =
      editScopeRaw === 'location' ||
      ((explicitBodyLoc !== null || explicitQueryLoc !== null) && editScopeRaw !== 'master' && editScopeRaw !== 'all');

    if (isSingleLocationEdit) {
      if (!targetLocId) {
        return res.status(400).json({ success: false, message: 'location_id is required for location edit.' });
      }
      const locCheck = await validateLocationIdsForBusiness(businessId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      const [prevRows] = await db.execute(
        `SELECT COALESCE(pgl_ov.assignment_type, 'Category') AS assignment_type,
                pgl_ov.category_ids AS category_ids,
                pgl_ov.product_ids AS product_ids
           FROM printer_groups pg
           LEFT JOIN printer_group_locations pgl_ov ON pgl_ov.printer_group_id = pg.id AND pgl_ov.location_id = ?
          WHERE pg.id = ?`,
        [targetLocId, id]
      );
      const prevLocRow = { ...existingRow, ...(prevRows[0] || {}) };
      const ov = buildPrinterGroupOverrideValues(req.body || {}, prevLocRow);

      if (req.body?.update_master === true) {
        if (!name || String(name).trim() === '') {
          return res.status(400).json({ success: false, message: 'Printer group name is required.' });
        }
        await db.execute(
          'UPDATE printer_groups SET name = ?, description = ? WHERE id = ? AND business_id = ?',
          [String(name).trim(), description !== undefined ? (description ? String(description).trim() : null) : existingRow.description, id, businessId]
        );
      }

      const normAssignments = normalizePgAssignments(newLocationAssignments, { ...prevLocRow, ...ov.values });
      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'printer_group_locations',
        fkColumn: 'printer_group_id',
        businessId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: ov.values,
        newLocationAssignments: normAssignments,
        allowedCols: PRINTER_GROUP_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }

      return res.status(200).json({
        success: true,
        message: 'Printer group updated for selected location.',
        printer_group: await buildFormattedPrinterGroup(id, businessId, targetLocId),
      });
    }

    // Mode C: Master update
    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Printer group name is required.',
      });
    }

    let nextLocationIds = null;
    if (req.body.location_ids !== undefined || req.body.location_id !== undefined || req.body.locationId !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const trimmedName = String(name).trim();
    const baseGroup = (await buildFormattedPrinterGroup(id, businessId, oldLocIds[0] || null)) || existingRow;
    const ov = buildPrinterGroupOverrideValues({ assignment_type, category_ids, product_ids }, baseGroup);

    await db.execute(
      `UPDATE printer_groups
       SET name = ?, description = ?
       WHERE id = ? AND business_id = ?`,
      [
        trimmedName,
        description !== undefined ? (description ? String(description).trim() : null) : existingRow.description,
        id,
        businessId,
      ]
    );

    const effectiveLocs = nextLocationIds || oldLocIds;
    if (nextLocationIds) {
      await syncEntityLocations(db, 'printer_group_locations', 'printer_group_id', businessId, id, nextLocationIds);
    }
    const addedLocs = effectiveLocs.filter((lid) => !oldLocIds.includes(lid));
    const locsToWriteOv = req.body?.apply_to_all_locations === true || effectiveLocs.length === 1 ? effectiveLocs : addedLocs;
    if (locsToWriteOv.length > 0) {
      await upsertEntityLocationOverrides(
        db,
        'printer_group_locations',
        'printer_group_id',
        businessId,
        id,
        locsToWriteOv.map((lid) => ({ location_id: lid, values: ov.values })),
        PRINTER_GROUP_OVERRIDE_COLS
      );
    }

    return res.status(200).json({
      success: true,
      message: 'Printer group updated successfully.',
      printer_group: await buildFormattedPrinterGroup(id, businessId, null),
    });
  } catch (error) {
    console.error('updatePrinterGroup error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update printer group.',
      error: error.message,
    });
  }
}

/**
 * DELETE /api/printer-groups/:id
 */
async function deletePrinterGroup(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }
    const { id } = req.params;

    const access = await authorizePrinterGroup(id, businessId, req);
    if (!access.found) {
      return res.status(404).json({
        success: false,
        message: 'Printer group not found or belongs to another business.',
      });
    }
    if (!access.authorized) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Printer group is not assigned to the selected location.',
      });
    }

    await db.execute(
      'DELETE FROM printer_group_locations WHERE printer_group_id = ? AND business_id = ?',
      [id, businessId]
    );

    const [result] = await db.execute(
      `DELETE FROM printer_groups WHERE id = ? AND business_id = ?`,
      [id, businessId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Printer group not found or belongs to another business.',
      });
    }

    // Remove the deleted group reference from any printers configured with it.
    try {
      const deletedId = parseInt(id, 10);
      const [printers] = await db.execute(
        `SELECT id, printer_group_id, printer_group_ids FROM printers WHERE business_id = ?`,
        [businessId]
      );
      for (const p of printers) {
        let gIds = parseIdArray(p.printer_group_ids);
        if (gIds.length === 0 && p.printer_group_id != null) {
          gIds = parseIdArray([p.printer_group_id]);
        }
        if (gIds.includes(deletedId)) {
          const nextIds = gIds.filter((gid) => gid !== deletedId);
          await db.execute(
            `UPDATE printers SET printer_group_id = ?, printer_group_ids = ? WHERE id = ? AND business_id = ?`,
            [nextIds[0] || null, nextIds.length > 0 ? JSON.stringify(nextIds) : null, p.id, businessId]
          );
        }
      }
    } catch (_) {
      // Non-fatal if column isn't present in older mocks.
    }

    return res.status(200).json({
      success: true,
      message: 'Printer group deleted successfully.',
    });
  } catch (error) {
    console.error('deletePrinterGroup error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete printer group.',
      error: error.message,
    });
  }
}

module.exports = {
  getPrinterGroups,
  getPrinterGroupById,
  addPrinterGroup,
  updatePrinterGroup,
  deletePrinterGroup,
};
