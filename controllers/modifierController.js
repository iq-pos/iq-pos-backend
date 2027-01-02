const db = require('../config/db');
const { emitToBusiness } = require('../socket');
const {
  validateModifierPayload,
  validateModifierSetPayload,
  fetchModifiersForBusiness,
  fetchModifierSetsForBusiness,
  getParentComboProductIdsForChildIds,
  parsePositiveIntArray,
} = require('../utils/modifierHelper');
const {
  markEntitiesUpdatedForAllTerminals,
  parseTerminalId,
} = require('../utils/productSyncTracker');
const {
  resolveWriteLocationIds,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
} = require('../utils/locationValidator');

const MODIFIER_OVERRIDE_COLS = ['price', 'status'];
const MODIFIER_SET_OVERRIDE_COLS = ['min_selection', 'max_selection', 'status'];

function getOriginTerminalId(req) {
  return (
    parseTerminalId(req.body?.origin_terminal_id) ||
    parseTerminalId(req.headers['x-terminal-id']) ||
    parseTerminalId(req.query?.terminal_id)
  );
}

/**
 * Resolve all modifier_set_ids and product_ids (plus parent combos) affected by a modifier.
 */
async function collectAffectedEntitiesForModifier(runner, businessId, modifierId) {
  const biz = String(businessId);
  const [setRows] = await runner.execute(
    `SELECT DISTINCT msm.modifier_set_id
       FROM modifier_set_modifiers msm
      INNER JOIN modifier_sets ms ON ms.id = msm.modifier_set_id
      WHERE msm.business_id = ?
        AND msm.modifier_id = ?
        AND ms.is_deleted = 0`,
    [biz, Number(modifierId)]
  );
  const affectedSetIds = setRows.map((r) => Number(r.modifier_set_id));
  if (affectedSetIds.length === 0) {
    return { affectedSetIds: [], affectedProductIds: [], parentComboIds: [] };
  }

  const setPh = affectedSetIds.map(() => '?').join(', ');
  const [prodRows] = await runner.execute(
    `SELECT DISTINCT product_id
       FROM modifier_set_products
      WHERE business_id = ?
        AND modifier_set_id IN (${setPh})`,
    [biz, ...affectedSetIds]
  );
  const affectedProductIds = prodRows.map((r) => Number(r.product_id));
  const parentComboIds = await getParentComboProductIdsForChildIds(
    runner,
    biz,
    affectedProductIds
  );

  return { affectedSetIds, affectedProductIds, parentComboIds };
}

/**
 * Mark product_sync_tracking rows for modified sets/products/combos in a single batch call.
 */
async function markCascadeSync({
  businessId,
  originTerminalId = null,
  locationIds = null,
  modifiers = [],
  modifierSets = [],
  productIds = [],
  parentComboIds = [],
}) {
  const entities = [];
  for (const m of modifiers) {
    entities.push({ entityType: 'modifier', entityId: m.id, changeType: m.changeType || 'updated', locationIds });
  }
  for (const ms of modifierSets) {
    entities.push({ entityType: 'modifier_set', entityId: ms.id, changeType: ms.changeType || 'updated', locationIds });
  }
  const allProducts = new Set([...parsePositiveIntArray(productIds), ...parsePositiveIntArray(parentComboIds)]);
  for (const pid of allProducts) {
    entities.push({ entityType: 'product', entityId: pid, changeType: 'updated' });
  }
  if (entities.length === 0) return;

  await markEntitiesUpdatedForAllTerminals(entities, businessId, {
    excludeTerminalId: originTerminalId,
    locationIds,
  });
}

// =============================================================================
// INDIVIDUAL MODIFIERS CRUD
// =============================================================================

exports.getModifiers = async (req, res) => {
  try {
    const businessId = req.businessId;
    const { search = '', status = '', active_only = '', page = 1, limit = 50, all = '' } = req.query;

    const activeOnly = String(active_only).toLowerCase() === 'true' || active_only === '1';
    let list = await fetchModifiersForBusiness(db, businessId, {
      activeOnly,
      search: String(search || ''),
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });

    if (status && ['Active', 'Inactive'].includes(String(status))) {
      list = list.filter((item) => item.status === status);
    }

    const stats = {
      total: list.length,
      active: list.filter((m) => m.status === 'Active').length,
      inactive: list.filter((m) => m.status === 'Inactive').length,
    };

    const returnAll = String(all).toLowerCase() === 'true' || all === '1';
    if (returnAll) {
      return res.json({
        success: true,
        modifiers: list,
        total: list.length,
        stats,
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;
    const paged = list.slice(offset, offset + limitNum);

    return res.json({
      success: true,
      modifiers: paged,
      total: list.length,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(list.length / limitNum)),
      stats,
    });
  } catch (err) {
    console.error('getModifiers error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load modifiers.' });
  }
};

exports.getModifierById = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid modifier id.' });

    const rows = await fetchModifiersForBusiness(db, req.businessId, {
      ids: [id],
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Modifier not found.' });
    }
    return res.json({ success: true, modifier: rows[0] });
  } catch (err) {
    console.error('getModifierById error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load modifier.' });
  }
};

exports.createModifier = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const { error, value } = validateModifierPayload(req.body || {});
    if (error) {
      conn.release();
      return res.status(400).json({ success: false, message: error });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: true });
    if (!locCheck.valid) {
      conn.release();
      return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
    }
    const targetLocationIds = locCheck.locationIds;

    // Check duplicate active modifier name in same business
    const [dupes] = await conn.execute(
      `SELECT id FROM modifiers WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) LIMIT 1`,
      [businessId, value.name]
    );
    if (dupes.length > 0) {
      conn.release();
      return res.status(409).json({
        success: false,
        message: `A modifier named "${value.name}" already exists.`,
      });
    }

    await conn.beginTransaction();
    const [result] = await conn.execute(
      `INSERT INTO modifiers (business_id, name, is_deleted)
       VALUES (?, ?, 0)`,
      [businessId, value.name]
    );

    const createdId = Number(result.insertId);
    await upsertEntityLocationOverrides(
      conn,
      'modifier_locations',
      'modifier_id',
      businessId,
      createdId,
      targetLocationIds.map((lid) => ({
        location_id: lid,
        values: { price: value.price, status: value.status },
      })),
      MODIFIER_OVERRIDE_COLS
    );
    await conn.commit();
    conn.release();

    const [created] = await fetchModifiersForBusiness(db, businessId, {
      ids: [createdId],
      locationId: targetLocationIds[0],
    });

    await markCascadeSync({
      businessId,
      originTerminalId: getOriginTerminalId(req),
      locationIds: targetLocationIds,
      modifiers: [{ id: createdId, changeType: 'created' }],
    });

    emitToBusiness(businessId, 'modifier.created', {
      business_id: businessId,
      location_id: targetLocationIds[0],
      location_ids: targetLocationIds,
      modifier_id: createdId,
      modifier: created,
    });

    return res.status(201).json({
      success: true,
      message: 'Modifier created successfully.',
      modifier: created,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('createModifier error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create modifier.' });
  }
};

exports.updateModifier = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const id = parseInt(req.params.id, 10);
    if (!id) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid modifier id.' });
    }

    const existingList = await fetchModifiersForBusiness(db, businessId, {
      ids: [id],
      ...(req.user?.role === 'Staff' ? { allowedLocationIds: req.allowedLocationIds } : {}),
    });
    if (existingList.length === 0) {
      conn.release();
      return res.status(404).json({ success: false, message: 'Modifier not found.' });
    }
    const existingMaster = existingList[0];
    const oldLocIds = existingMaster.location_ids || [];
    const scope = String(req.body?.edit_scope || '').trim().toLowerCase();
    const newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);
    const targetLocId = resolveTargetLocationIdFromReq(req);

    if (scope === 'assign_locations') {
      if (newLocationAssignments.length === 0) {
        conn.release();
        return res.status(400).json({ success: false, message: 'At least one new location assignment is required.' });
      }
      let baseValues = { price: existingMaster.price, status: existingMaster.status };
      const baseLocId = parseInt(req.body?.base_location_id, 10) || targetLocId;
      if (baseLocId) {
        const [baseRows] = await fetchModifiersForBusiness(db, businessId, { ids: [id], locationId: baseLocId });
        if (baseRows) baseValues = { price: baseRows.price, status: baseRows.status };
      }
      await conn.beginTransaction();
      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'modifier_locations',
        fkColumn: 'modifier_id',
        businessId,
        entityId: id,
        currentValues: baseValues,
        newLocationAssignments,
        allowedCols: MODIFIER_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      await conn.commit();
      conn.release();

      const assignedLocIds = applyRes.updatedLocationIds || [];
      const [updated] = await fetchModifiersForBusiness(db, businessId, { ids: [id] });
      const { affectedSetIds, affectedProductIds, parentComboIds } =
        await collectAffectedEntitiesForModifier(db, businessId, id);
      if (assignedLocIds.length > 0) {
        await markCascadeSync({
          businessId,
          originTerminalId: getOriginTerminalId(req),
          locationIds: assignedLocIds,
          modifiers: [{ id, changeType: 'created' }],
          modifierSets: affectedSetIds.map((sid) => ({ id: sid, changeType: 'updated' })),
          productIds: affectedProductIds,
          parentComboIds,
        });
        emitToBusiness(businessId, 'modifier.updated', {
          business_id: businessId,
          location_id: assignedLocIds[0],
          location_ids: assignedLocIds,
          modifier_id: id,
          modifier: updated,
          affected_set_ids: affectedSetIds,
        });
      }
      return res.json({
        success: true,
        message: 'Modifier assigned to selected location(s) successfully.',
        modifier: updated,
      });
    }

    if (scope === 'location') {
      if (!targetLocId) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Target location_id is required for location-scoped edit.' });
      }
      const locCheck = await resolveWriteLocationIds({ ...req, body: { ...req.body, location_id: targetLocId } }, { multi: false, requireActive: false });
      if (!locCheck.valid) {
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      const payloadInput = {
        name: req.body?.name !== undefined ? req.body.name : existingMaster.name,
        price: req.body?.price !== undefined ? req.body.price : existingMaster.price,
        status: req.body?.status !== undefined ? req.body.status : existingMaster.status,
      };
      const { error, value } = validateModifierPayload(payloadInput);
      if (error) {
        conn.release();
        return res.status(400).json({ success: false, message: error });
      }

      await conn.beginTransaction();
      if (req.body?.update_master === true && req.body?.name !== undefined) {
        const [dupes] = await conn.execute(
          `SELECT id FROM modifiers
            WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
          [businessId, value.name, id]
        );
        if (dupes.length > 0) {
          await conn.rollback();
          conn.release();
          return res.status(409).json({
            success: false,
            message: `Another modifier named "${value.name}" already exists.`,
          });
        }
        await conn.execute(
          `UPDATE modifiers SET name = ? WHERE id = ? AND business_id = ? AND is_deleted = 0`,
          [value.name, id, businessId]
        );
      }

      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'modifier_locations',
        fkColumn: 'modifier_id',
        businessId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: { price: value.price, status: value.status },
        newLocationAssignments,
        allowedCols: MODIFIER_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      await conn.commit();
      conn.release();

      const touchedLocIds = applyRes.updatedLocationIds || [targetLocId];
      const [updated] = await fetchModifiersForBusiness(db, businessId, { ids: [id], locationId: targetLocId });
      const { affectedSetIds, affectedProductIds, parentComboIds } =
        await collectAffectedEntitiesForModifier(db, businessId, id);
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: touchedLocIds,
        modifiers: [{ id, changeType: 'updated' }],
        modifierSets: affectedSetIds.map((sid) => ({ id: sid, changeType: 'updated' })),
        productIds: affectedProductIds,
        parentComboIds,
      });
      emitToBusiness(businessId, 'modifier.updated', {
        business_id: businessId,
        location_id: targetLocId,
        location_ids: touchedLocIds,
        modifier_id: id,
        modifier: updated,
        affected_set_ids: affectedSetIds,
      });
      return res.json({
        success: true,
        message: 'Modifier updated for selected location.',
        modifier: updated,
      });
    }

    const { error, value } = validateModifierPayload(req.body || {});
    if (error) {
      conn.release();
      return res.status(400).json({ success: false, message: error });
    }

    let nextLocationIds = oldLocIds;
    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: false });
      if (!locCheck.valid) {
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const [dupes] = await conn.execute(
      `SELECT id FROM modifiers
        WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
      [businessId, value.name, id]
    );
    if (dupes.length > 0) {
      conn.release();
      return res.status(409).json({
        success: false,
        message: `Another modifier named "${value.name}" already exists.`,
      });
    }

    await conn.beginTransaction();
    await conn.execute(
      `UPDATE modifiers SET name = ?
        WHERE id = ? AND business_id = ? AND is_deleted = 0`,
      [value.name, id, businessId]
    );
    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      await syncEntityLocations(conn, 'modifier_locations', 'modifier_id', businessId, id, nextLocationIds);
    }
    if (
      nextLocationIds.length > 0 &&
      (req.body?.price !== undefined || req.body?.status !== undefined || req.body?.location_ids !== undefined || req.body?.location_id !== undefined)
    ) {
      await upsertEntityLocationOverrides(
        conn,
        'modifier_locations',
        'modifier_id',
        businessId,
        id,
        nextLocationIds.map((lid) => ({
          location_id: lid,
          values: { price: value.price, status: value.status },
        })),
        MODIFIER_OVERRIDE_COLS
      );
    }
    await conn.commit();
    conn.release();

    const [updated] = await fetchModifiersForBusiness(db, businessId, { ids: [id] });
    const { affectedSetIds, affectedProductIds, parentComboIds } =
      await collectAffectedEntitiesForModifier(db, businessId, id);

    const removedLocIds = oldLocIds.filter((lid) => !nextLocationIds.includes(lid));
    if (nextLocationIds.length > 0) {
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: nextLocationIds,
        modifiers: [{ id, changeType: 'updated' }],
        modifierSets: affectedSetIds.map((sid) => ({ id: sid, changeType: 'updated' })),
        productIds: affectedProductIds,
        parentComboIds,
      });

      emitToBusiness(businessId, 'modifier.updated', {
        business_id: businessId,
        location_id: nextLocationIds[0] || null,
        location_ids: nextLocationIds,
        modifier_id: id,
        modifier: updated,
        affected_set_ids: affectedSetIds,
      });
    }
    if (removedLocIds.length > 0) {
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: removedLocIds,
        modifiers: [{ id, changeType: 'deleted' }],
        modifierSets: affectedSetIds.map((sid) => ({ id: sid, changeType: 'updated' })),
        productIds: affectedProductIds,
        parentComboIds,
      });

      emitToBusiness(businessId, 'modifier.deleted', {
        business_id: businessId,
        location_id: removedLocIds[0],
        location_ids: removedLocIds,
        modifier_id: id,
        affected_set_ids: affectedSetIds,
      });
    }

    return res.json({
      success: true,
      message: 'Modifier updated successfully.',
      modifier: updated,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('updateModifier error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update modifier.' });
  }
};

exports.deleteModifier = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const id = parseInt(req.params.id, 10);
    if (!id) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid modifier id.' });
    }

    await conn.beginTransaction();

    const [existing] = await conn.execute(
      `SELECT id, name FROM modifiers WHERE id = ? AND business_id = ? AND is_deleted = 0`,
      [id, businessId]
    );
    if (existing.length === 0) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'Modifier not found.' });
    }
    const oldLocIds = await getEntityLocationIds(conn, 'modifier_locations', 'modifier_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({ success: false, message: 'Forbidden: Modifier outside your authorized locations.' });
    }

    const { affectedSetIds, affectedProductIds, parentComboIds } =
      await collectAffectedEntitiesForModifier(conn, businessId, id);

    // Unlink from modifier sets while preserving order_item_modifiers historical snapshots
    await conn.execute(
      `DELETE FROM modifier_set_modifiers WHERE business_id = ? AND modifier_id = ?`,
      [businessId, id]
    );

    await conn.execute(
      `UPDATE modifiers SET is_deleted = 1 WHERE id = ? AND business_id = ?`,
      [id, businessId]
    );
    await conn.execute(
      `UPDATE modifier_locations SET status = 'Inactive' WHERE modifier_id = ? AND business_id = ?`,
      [id, businessId]
    );

    await conn.commit();
    conn.release();

    await markCascadeSync({
      businessId,
      originTerminalId: getOriginTerminalId(req),
      locationIds: oldLocIds,
      modifiers: [{ id, changeType: 'deleted' }],
      modifierSets: affectedSetIds.map((sid) => ({ id: sid, changeType: 'updated' })),
      productIds: affectedProductIds,
      parentComboIds,
    });

    const delModLocIds = oldLocIds.length > 0 ? oldLocIds : (req.locationId ? [Number(req.locationId)] : []);
    if (delModLocIds.length > 0) {
      emitToBusiness(businessId, 'modifier.deleted', {
        business_id: businessId,
        location_id: delModLocIds[0],
        location_ids: delModLocIds,
        modifier_id: id,
        affected_set_ids: affectedSetIds,
      });
    } else {
      console.warn(`[Modifiers] Skipping modifier.deleted emit for modifier ${id}: no valid location_ids.`);
    }

    return res.json({
      success: true,
      message: 'Modifier deleted successfully.',
      modifier_id: id,
      affected_set_ids: affectedSetIds,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('deleteModifier error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete modifier.' });
  }
};

// =============================================================================
// MODIFIER SETS CRUD
// =============================================================================

async function verifyOwnedIds(runner, table, businessId, ids, extraWhere = '') {
  if (ids.length === 0) return [];
  const ph = ids.map(() => '?').join(', ');
  const [rows] = await runner.execute(
    `SELECT id FROM \`${table}\` WHERE business_id = ? AND id IN (${ph}) ${extraWhere}`,
    [String(businessId), ...ids]
  );
  return rows.map((r) => Number(r.id));
}

exports.getModifierSets = async (req, res) => {
  try {
    const businessId = req.businessId;
    const { search = '', status = '', active_only = '', page = 1, limit = 50, all = '' } = req.query;

    const activeOnly = String(active_only).toLowerCase() === 'true' || active_only === '1';
    let sets = await fetchModifierSetsForBusiness(db, businessId, {
      activeOnly,
      search: String(search || ''),
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });

    if (status && ['Active', 'Inactive'].includes(String(status))) {
      sets = sets.filter((s) => s.status === status);
    }

    const stats = {
      total: sets.length,
      active: sets.filter((s) => s.status === 'Active').length,
      inactive: sets.filter((s) => s.status === 'Inactive').length,
    };

    const returnAll = String(all).toLowerCase() === 'true' || all === '1';
    if (returnAll) {
      return res.json({
        success: true,
        modifier_sets: sets,
        total: sets.length,
        stats,
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
    const offset = (pageNum - 1) * limitNum;

    return res.json({
      success: true,
      modifier_sets: sets.slice(offset, offset + limitNum),
      total: sets.length,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(sets.length / limitNum)),
      stats,
    });
  } catch (err) {
    console.error('getModifierSets error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load modifier sets.' });
  }
};

exports.getModifierSetById = async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ success: false, message: 'Invalid modifier set id.' });

    const sets = await fetchModifierSetsForBusiness(db, req.businessId, {
      ids: [id],
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });
    if (sets.length === 0) {
      return res.status(404).json({ success: false, message: 'Modifier Set not found.' });
    }
    return res.json({ success: true, modifier_set: sets[0] });
  } catch (err) {
    console.error('getModifierSetById error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load modifier set.' });
  }
};

exports.createModifierSet = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const { error, value } = validateModifierSetPayload(req.body || {});
    if (error) {
      conn.release();
      return res.status(400).json({ success: false, message: error });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: true });
    if (!locCheck.valid) {
      conn.release();
      return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
    }
    const targetLocationIds = locCheck.locationIds;

    await conn.beginTransaction();

    const [dupes] = await conn.execute(
      `SELECT id FROM modifier_sets WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) LIMIT 1`,
      [businessId, value.name]
    );
    if (dupes.length > 0) {
      await conn.rollback();
      conn.release();
      return res.status(409).json({
        success: false,
        message: `A modifier set named "${value.name}" already exists.`,
      });
    }

    // Verify modifier_ids and product_ids belong to this business
    const validModIds = await verifyOwnedIds(
      conn,
      'modifiers',
      businessId,
      value.modifier_ids,
      'AND is_deleted = 0'
    );
    if (validModIds.length !== value.modifier_ids.length) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({
        success: false,
        message: 'One or more selected modifiers do not exist or were deleted.',
      });
    }

    const validProdIds = await verifyOwnedIds(conn, 'products', businessId, value.product_ids);
    if (validProdIds.length !== value.product_ids.length) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({
        success: false,
        message: 'One or more selected products were not found.',
      });
    }

    const [ins] = await conn.execute(
      `INSERT INTO modifier_sets (business_id, name, is_deleted)
       VALUES (?, ?, 0)`,
      [businessId, value.name]
    );
    const setId = Number(ins.insertId);
    await upsertEntityLocationOverrides(
      conn,
      'modifier_set_locations',
      'modifier_set_id',
      businessId,
      setId,
      targetLocationIds.map((lid) => ({
        location_id: lid,
        values: {
          min_selection: value.min_selection,
          max_selection: value.max_selection,
          status: value.status,
        },
      })),
      MODIFIER_SET_OVERRIDE_COLS
    );

    for (let i = 0; i < value.product_ids.length; i += 1) {
      await conn.execute(
        `INSERT INTO modifier_set_products (business_id, modifier_set_id, product_id, display_order)
         VALUES (?, ?, ?, ?)`,
        [businessId, setId, value.product_ids[i], i]
      );
    }

    for (let i = 0; i < value.modifier_ids.length; i += 1) {
      await conn.execute(
        `INSERT INTO modifier_set_modifiers (business_id, modifier_set_id, modifier_id, display_order)
         VALUES (?, ?, ?, ?)`,
        [businessId, setId, value.modifier_ids[i], i]
      );
    }

    await conn.commit();
    conn.release();

    const [created] = await fetchModifierSetsForBusiness(db, businessId, { ids: [setId] });
    const parentComboIds = await getParentComboProductIdsForChildIds(
      db,
      businessId,
      value.product_ids
    );

    await markCascadeSync({
      businessId,
      originTerminalId: getOriginTerminalId(req),
      locationIds: targetLocationIds,
      modifierSets: [{ id: setId, changeType: 'created' }],
      productIds: value.product_ids,
      parentComboIds,
    });

    emitToBusiness(businessId, 'modifier_set.created', {
      business_id: businessId,
      location_id: targetLocationIds[0],
      location_ids: targetLocationIds,
      modifier_set_id: setId,
      modifier_set: created,
    });

    return res.status(201).json({
      success: true,
      message: 'Modifier Set created successfully.',
      modifier_set: created,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('createModifierSet error:', err);
    return res.status(500).json({ success: false, message: 'Failed to create modifier set.' });
  }
};

exports.updateModifierSet = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const id = parseInt(req.params.id, 10);
    if (!id) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid modifier set id.' });
    }

    const [existingRows] = await db.execute(
      `SELECT * FROM modifier_sets WHERE id = ? AND business_id = ? AND is_deleted = 0`,
      [id, businessId]
    );
    if (existingRows.length === 0) {
      conn.release();
      return res.status(404).json({ success: false, message: 'Modifier Set not found.' });
    }
    const oldLocIds = await getEntityLocationIds(db, 'modifier_set_locations', 'modifier_set_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      conn.release();
      return res.status(403).json({ success: false, message: 'Forbidden: Modifier Set outside your authorized locations.' });
    }

    const scope = String(req.body?.edit_scope || '').trim().toLowerCase();
    const newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);
    const targetLocId = resolveTargetLocationIdFromReq(req);

    const fetchedSets = await fetchModifierSetsForBusiness(db, businessId, {
      ids: [id],
      ...(req.user?.role === 'Staff' ? { allowedLocationIds: req.allowedLocationIds } : {}),
      ...(targetLocId && oldLocIds.includes(targetLocId) ? { locationId: targetLocId } : {}),
    });
    const hydratedSet = fetchedSets[0] || {};
    const existingSet = { ...existingRows[0], ...hydratedSet };

    if (scope === 'assign_locations') {
      if (newLocationAssignments.length === 0) {
        conn.release();
        return res.status(400).json({ success: false, message: 'At least one new location assignment is required.' });
      }
      let baseValues = {
        min_selection: Number(existingSet.min_selection || 0),
        max_selection: Math.max(1, Number(existingSet.max_selection || 1)),
        status: existingSet.status || 'Active',
      };
      const baseLocId = parseInt(req.body?.base_location_id, 10) || targetLocId;
      if (baseLocId) {
        const [baseRows] = await fetchModifierSetsForBusiness(db, businessId, { ids: [id], locationId: baseLocId });
        if (baseRows) {
          baseValues = {
            min_selection: baseRows.min_selection,
            max_selection: baseRows.max_selection,
            status: baseRows.status,
          };
        }
      }
      await conn.beginTransaction();
      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'modifier_set_locations',
        fkColumn: 'modifier_set_id',
        businessId,
        entityId: id,
        currentValues: baseValues,
        newLocationAssignments,
        allowedCols: MODIFIER_SET_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      await conn.commit();
      conn.release();

      const [updated] = await fetchModifierSetsForBusiness(db, businessId, { ids: [id] });
      const prodIds = updated ? updated.product_ids : [];
      const parentComboIds = await getParentComboProductIdsForChildIds(db, businessId, prodIds);
      const assignedLocIds = applyRes.updatedLocationIds || [];
      if (assignedLocIds.length > 0) {
        await markCascadeSync({
          businessId,
          originTerminalId: getOriginTerminalId(req),
          locationIds: assignedLocIds,
          modifierSets: [{ id, changeType: 'created' }],
          productIds: prodIds,
          parentComboIds,
        });
        emitToBusiness(businessId, 'modifier_set.updated', {
          business_id: businessId,
          location_id: assignedLocIds[0],
          location_ids: assignedLocIds,
          modifier_set_id: id,
          modifier_set: updated,
          affected_product_ids: prodIds,
        });
      }
      return res.json({
        success: true,
        message: 'Modifier Set assigned to selected location(s) successfully.',
        modifier_set: updated,
      });
    }

    if (scope === 'location') {
      if (!targetLocId) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Target location_id is required for location-scoped edit.' });
      }
      const locCheck = await resolveWriteLocationIds({ ...req, body: { ...req.body, location_id: targetLocId } }, { multi: false, requireActive: false });
      if (!locCheck.valid) {
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      const minSel = req.body?.min_selection !== undefined ? Number(req.body.min_selection) : Number(existingSet.min_selection || 0);
      const maxSel = req.body?.max_selection !== undefined ? Number(req.body.max_selection) : Math.max(1, Number(existingSet.max_selection || 1));
      const locStatus = req.body?.status !== undefined
        ? (String(req.body.status).trim().toLowerCase() === 'inactive' ? 'Inactive' : 'Active')
        : (existingSet.status || 'Active');

      if (!Number.isInteger(minSel) || minSel < 0) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Minimum selection must be a whole number >= 0.' });
      }
      if (!Number.isInteger(maxSel) || maxSel < 1) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Maximum selection must be a whole number >= 1.' });
      }
      if (minSel > maxSel) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Minimum selection cannot exceed Maximum selection.' });
      }

      await conn.beginTransaction();
      let affectedProductsForSync = null;
      if (req.body?.update_master === true) {
        const { error, value } = validateModifierSetPayload({
          name: req.body?.name !== undefined ? req.body.name : existingSet.name,
          min_selection: minSel,
          max_selection: maxSel,
          status: locStatus,
          modifier_ids: req.body?.modifier_ids,
          product_ids: req.body?.product_ids || [],
        });
        if (error) {
          await conn.rollback();
          conn.release();
          return res.status(400).json({ success: false, message: error });
        }
        const [dupes] = await conn.execute(
          `SELECT id FROM modifier_sets WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
          [businessId, value.name, id]
        );
        if (dupes.length > 0) {
          await conn.rollback();
          conn.release();
          return res.status(409).json({ success: false, message: `Another modifier set named "${value.name}" already exists.` });
        }
        const [oldProdRows] = await conn.execute(
          `SELECT product_id FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`,
          [businessId, id]
        );
        const oldProdIds = oldProdRows.map((r) => Number(r.product_id));
        affectedProductsForSync = [...new Set([...oldProdIds, ...value.product_ids])];

        await conn.execute(`UPDATE modifier_sets SET name = ? WHERE id = ? AND business_id = ?`, [value.name, id, businessId]);
        await conn.execute(`DELETE FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`, [businessId, id]);
        for (let i = 0; i < value.product_ids.length; i += 1) {
          await conn.execute(
            `INSERT INTO modifier_set_products (business_id, modifier_set_id, product_id, display_order) VALUES (?, ?, ?, ?)`,
            [businessId, id, value.product_ids[i], i]
          );
        }
        await conn.execute(`DELETE FROM modifier_set_modifiers WHERE business_id = ? AND modifier_set_id = ?`, [businessId, id]);
        for (let i = 0; i < value.modifier_ids.length; i += 1) {
          await conn.execute(
            `INSERT INTO modifier_set_modifiers (business_id, modifier_set_id, modifier_id, display_order) VALUES (?, ?, ?, ?)`,
            [businessId, id, value.modifier_ids[i], i]
          );
        }
      }

      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'modifier_set_locations',
        fkColumn: 'modifier_set_id',
        businessId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: { min_selection: minSel, max_selection: maxSel, status: locStatus },
        newLocationAssignments,
        allowedCols: MODIFIER_SET_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        conn.release();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      await conn.commit();
      conn.release();

      const [updated] = await fetchModifierSetsForBusiness(db, businessId, { ids: [id], locationId: targetLocId });
      const touchedLocIds = applyRes.updatedLocationIds || [targetLocId];
      const prodIds = affectedProductsForSync || (updated ? updated.product_ids : []);
      const parentComboIds = await getParentComboProductIdsForChildIds(db, businessId, prodIds);
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: touchedLocIds,
        modifierSets: [{ id, changeType: 'updated' }],
        productIds: prodIds,
        parentComboIds,
      });
      emitToBusiness(businessId, 'modifier_set.updated', {
        business_id: businessId,
        location_id: targetLocId,
        location_ids: touchedLocIds,
        modifier_set_id: id,
        modifier_set: updated,
        affected_product_ids: prodIds,
      });
      return res.json({
        success: true,
        message: 'Modifier Set updated for selected location.',
        modifier_set: updated,
      });
    }

    const { error, value } = validateModifierSetPayload(req.body || {});
    if (error) {
      conn.release();
      return res.status(400).json({ success: false, message: error });
    }

    await conn.beginTransaction();

    let nextLocationIds = oldLocIds;
    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: false });
      if (!locCheck.valid) {
        await conn.rollback();
        conn.release();
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const [dupes] = await conn.execute(
      `SELECT id FROM modifier_sets
        WHERE business_id = ? AND is_deleted = 0 AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
      [businessId, value.name, id]
    );
    if (dupes.length > 0) {
      await conn.rollback();
      conn.release();
      return res.status(409).json({
        success: false,
        message: `Another modifier set named "${value.name}" already exists.`,
      });
    }

    const validModIds = await verifyOwnedIds(
      conn,
      'modifiers',
      businessId,
      value.modifier_ids,
      'AND is_deleted = 0'
    );
    if (validModIds.length !== value.modifier_ids.length) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({
        success: false,
        message: 'One or more selected modifiers do not exist or were deleted.',
      });
    }

    const validProdIds = await verifyOwnedIds(conn, 'products', businessId, value.product_ids);
    if (validProdIds.length !== value.product_ids.length) {
      await conn.rollback();
      conn.release();
      return res.status(400).json({
        success: false,
        message: 'One or more selected products were not found.',
      });
    }

    const [oldProdRows] = await conn.execute(
      `SELECT product_id FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    const oldProductIds = oldProdRows.map((r) => Number(r.product_id));

    await conn.execute(
      `UPDATE modifier_sets
          SET name = ?
        WHERE id = ? AND business_id = ?`,
      [value.name, id, businessId]
    );

    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      await syncEntityLocations(conn, 'modifier_set_locations', 'modifier_set_id', businessId, id, nextLocationIds);
    }
    if (
      nextLocationIds.length > 0 &&
      (req.body?.min_selection !== undefined ||
        req.body?.max_selection !== undefined ||
        req.body?.status !== undefined ||
        req.body?.location_ids !== undefined ||
        req.body?.location_id !== undefined)
    ) {
      await upsertEntityLocationOverrides(
        conn,
        'modifier_set_locations',
        'modifier_set_id',
        businessId,
        id,
        nextLocationIds.map((lid) => ({
          location_id: lid,
          values: {
            min_selection: value.min_selection,
            max_selection: value.max_selection,
            status: value.status,
          },
        })),
        MODIFIER_SET_OVERRIDE_COLS
      );
    }

    await conn.execute(
      `DELETE FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    for (let i = 0; i < value.product_ids.length; i += 1) {
      await conn.execute(
        `INSERT INTO modifier_set_products (business_id, modifier_set_id, product_id, display_order)
         VALUES (?, ?, ?, ?)`,
        [businessId, id, value.product_ids[i], i]
      );
    }

    await conn.execute(
      `DELETE FROM modifier_set_modifiers WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    for (let i = 0; i < value.modifier_ids.length; i += 1) {
      await conn.execute(
        `INSERT INTO modifier_set_modifiers (business_id, modifier_set_id, modifier_id, display_order)
         VALUES (?, ?, ?, ?)`,
        [businessId, id, value.modifier_ids[i], i]
      );
    }

    await conn.commit();
    conn.release();

    const [updated] = await fetchModifierSetsForBusiness(db, businessId, { ids: [id] });
    const affectedProductsUnion = [...new Set([...oldProductIds, ...value.product_ids])];
    const parentComboIds = await getParentComboProductIdsForChildIds(
      db,
      businessId,
      affectedProductsUnion
    );

    const removedLocIds = oldLocIds.filter((lid) => !nextLocationIds.includes(lid));
    if (nextLocationIds.length > 0) {
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: nextLocationIds,
        modifierSets: [{ id, changeType: 'updated' }],
        productIds: affectedProductsUnion,
        parentComboIds,
      });

      emitToBusiness(businessId, 'modifier_set.updated', {
        business_id: businessId,
        location_id: nextLocationIds[0] || null,
        location_ids: nextLocationIds,
        modifier_set_id: id,
        modifier_set: updated,
        affected_product_ids: affectedProductsUnion,
      });
    }
    if (removedLocIds.length > 0) {
      await markCascadeSync({
        businessId,
        originTerminalId: getOriginTerminalId(req),
        locationIds: removedLocIds,
        modifierSets: [{ id, changeType: 'deleted' }],
        productIds: affectedProductsUnion,
        parentComboIds,
      });

      emitToBusiness(businessId, 'modifier_set.deleted', {
        business_id: businessId,
        location_id: removedLocIds[0],
        location_ids: removedLocIds,
        modifier_set_id: id,
        affected_product_ids: affectedProductsUnion,
      });
    }

    return res.json({
      success: true,
      message: 'Modifier Set updated successfully.',
      modifier_set: updated,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('updateModifierSet error:', err);
    return res.status(500).json({ success: false, message: 'Failed to update modifier set.' });
  }
};

exports.deleteModifierSet = async (req, res) => {
  const conn = await db.getConnection();
  try {
    const businessId = String(req.businessId);
    const id = parseInt(req.params.id, 10);
    if (!id) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Invalid modifier set id.' });
    }

    await conn.beginTransaction();

    const [existing] = await conn.execute(
      `SELECT id, name FROM modifier_sets WHERE id = ? AND business_id = ? AND is_deleted = 0`,
      [id, businessId]
    );
    if (existing.length === 0) {
      await conn.rollback();
      conn.release();
      return res.status(404).json({ success: false, message: 'Modifier Set not found.' });
    }
    const oldLocIds = await getEntityLocationIds(conn, 'modifier_set_locations', 'modifier_set_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      await conn.rollback();
      conn.release();
      return res.status(403).json({ success: false, message: 'Forbidden: Modifier Set outside your authorized locations.' });
    }

    const [prodRows] = await conn.execute(
      `SELECT product_id FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    const previouslyLinkedProductIds = prodRows.map((r) => Number(r.product_id));

    await conn.execute(
      `DELETE FROM modifier_set_products WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    await conn.execute(
      `DELETE FROM modifier_set_modifiers WHERE business_id = ? AND modifier_set_id = ?`,
      [businessId, id]
    );
    await conn.execute(
      `UPDATE modifier_sets SET is_deleted = 1 WHERE id = ? AND business_id = ?`,
      [id, businessId]
    );
    await conn.execute(
      `UPDATE modifier_set_locations SET status = 'Inactive' WHERE modifier_set_id = ? AND business_id = ?`,
      [id, businessId]
    );

    await conn.commit();
    conn.release();

    const parentComboIds = await getParentComboProductIdsForChildIds(
      db,
      businessId,
      previouslyLinkedProductIds
    );

    await markCascadeSync({
      businessId,
      originTerminalId: getOriginTerminalId(req),
      locationIds: oldLocIds,
      modifierSets: [{ id, changeType: 'deleted' }],
      productIds: previouslyLinkedProductIds,
      parentComboIds,
    });

    const delSetLocIds = oldLocIds.length > 0 ? oldLocIds : (req.locationId ? [Number(req.locationId)] : []);
    if (delSetLocIds.length > 0) {
      emitToBusiness(businessId, 'modifier_set.deleted', {
        business_id: businessId,
        location_id: delSetLocIds[0],
        location_ids: delSetLocIds,
        modifier_set_id: id,
        affected_product_ids: previouslyLinkedProductIds,
      });
    } else {
      console.warn(`[Modifiers] Skipping modifier_set.deleted emit for set ${id}: no valid location_ids.`);
    }

    return res.json({
      success: true,
      message: 'Modifier Set deleted successfully.',
      modifier_set_id: id,
    });
  } catch (err) {
    try { await conn.rollback(); } catch (_) {}
    conn.release();
    console.error('deleteModifierSet error:', err);
    return res.status(500).json({ success: false, message: 'Failed to delete modifier set.' });
  }
};

// =============================================================================
// POS SYNC BUNDLE
// =============================================================================

exports.getSyncBundle = async (req, res) => {
  try {
    const businessId = String(req.businessId);
    const [[timeRow]] = await db.execute('SELECT NOW() AS server_time');
    const serverTime =
      timeRow?.server_time instanceof Date
        ? timeRow.server_time.toISOString()
        : String(timeRow?.server_time || new Date().toISOString());

    const modifiers = await fetchModifiersForBusiness(db, businessId, {
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });
    const modifierSets = await fetchModifierSetsForBusiness(db, businessId, {
      locationId: req.locationId,
      allowedLocationIds: req.allowedLocationIds,
    });

    const productMappings = [];
    const modifierMappings = [];

    for (const ms of modifierSets) {
      for (const p of ms.products) {
        productMappings.push({
          modifier_set_id: ms.id,
          product_id: p.id,
          display_order: p.display_order || 0,
        });
      }
      for (const m of ms.modifiers) {
        modifierMappings.push({
          modifier_set_id: ms.id,
          modifier_id: m.id,
          display_order: m.display_order || 0,
        });
      }
    }

    return res.json({
      success: true,
      modifiers,
      modifier_sets: modifierSets,
      product_mappings: productMappings,
      modifier_mappings: modifierMappings,
      server_time: serverTime,
    });
  } catch (err) {
    console.error('getSyncBundle error:', err);
    return res.status(500).json({ success: false, message: 'Failed to load modifier sync bundle.' });
  }
};
