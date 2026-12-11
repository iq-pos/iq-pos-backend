const db = require('../config/db');
const { resolveBusinessIdFromReq } = require('../utils/businessValidator');
const {
  buildJunctionLocationFilterSql,
  buildDefaultOverrideJoinSql,
  resolveWriteLocationIds,
  attachLocationMetadata,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
} = require('../utils/locationValidator');

const PM_OVERRIDE_COLS = ['is_enabled', 'display_order', 'available_in'];

async function authorizePaymentMethodAccess(pmId, req) {
  if (!req || !req.locationScope) return true;
  const [rows] = await db.execute(
    'SELECT location_id FROM payment_method_locations WHERE payment_method_id = ?',
    [pmId]
  );
  if (rows.length === 0) return true;
  const pmLocs = rows.map((r) => Number(r.location_id));
  if (req.locationScope === 'all') {
    return Array.isArray(req.locationIds) && pmLocs.some((id) => req.locationIds.includes(id));
  }
  return pmLocs.includes(Number(req.locationId));
}

async function formatPaymentMethodsWithLocations(rows) {
  return attachLocationMetadata(rows, {
    junctionTable: 'payment_method_locations',
    fkColumn: 'payment_method_id',
    overrideCols: PM_OVERRIDE_COLS,
  });
}

const VALID_CHANNELS = ['POS', 'Smart Ordering', 'Both'];

function normalizeChannel(raw) {
  if (raw === undefined || raw === null) return null;
  const v = String(raw).trim().toLowerCase();
  if (!v) return null;
  if (v === 'pos') return 'POS';
  if (v === 'smart_ordering' || v === 'smart ordering' || v === 'smartordering') {
    return 'Smart Ordering';
  }
  if (v === 'both' || v === 'all') return 'Both';
  return null;
}

function parseEnabledFlag(val) {
  return (val === false || val === 0 || val === '0' || String(val).trim().toLowerCase() === 'false')
    ? 0
    : 1;
}

function isPermanentCashRow(row) {
  if (!row) return false;
  return (
    Number(row.is_permanent) === 1 ||
    String(row.code || '').trim().toLowerCase() === 'cash' ||
    String(row.name || '').trim().toLowerCase() === 'cash'
  );
}

/**
 * GET /api/payment-methods
 * Retrieve payment methods.
 * Supports:
 *   ?enabled_only=true|1
 *   ?channel=pos|smart_ordering|both (case-insensitive)
 */
async function getPaymentMethods(req, res) {
  try {
    const { enabled_only, channel } = req.query;
    const businessId = req.businessId || resolveBusinessIdFromReq(req);

    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const locFilter = buildJunctionLocationFilterSql('payment_method_locations', 'payment_method_id', 'pm', req);
    const ovJoin = singleLocId
      ? {
          joinSql: 'INNER JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?',
          params: [singleLocId],
        }
      : buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', req);

    const joinSql = ovJoin.joinSql;
    const selectFields = `pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
         COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
         COALESCE(pml_ov.display_order, 0) AS display_order,
         COALESCE(pml_ov.available_in, 'Both') AS available_in,
         pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at`;
    const conditions = singleLocId ? ['pm.business_id = ?'] : ['pm.business_id = ?', locFilter.clause];
    const params = singleLocId
      ? [...ovJoin.params, businessId]
      : [...ovJoin.params, businessId, ...locFilter.params];
    const effEnabled = 'COALESCE(pml_ov.is_enabled, 1)';
    const effAvail = "COALESCE(pml_ov.available_in, 'Both')";
    const effOrder = 'COALESCE(pml_ov.display_order, 0)';

    if (enabled_only === 'true' || enabled_only === '1') {
      conditions.push(`${effEnabled} = 1`);
    }

    if (channel !== undefined && String(channel).trim() !== '') {
      const normalized = normalizeChannel(channel);
      if (!normalized) {
        return res.status(400).json({
          success: false,
          message: `Invalid channel filter "${channel}". Allowed values: POS, Smart Ordering, Both.`,
        });
      }
      if (normalized === 'POS') {
        conditions.push(`${effAvail} IN ('POS', 'Both')`);
      } else if (normalized === 'Smart Ordering') {
        conditions.push(`${effAvail} IN ('Smart Ordering', 'Both')`);
      } else {
        conditions.push(`${effAvail} = 'Both'`);
      }
    }

    let sql = `SELECT ${selectFields} FROM payment_methods pm ${joinSql} WHERE ` + conditions.join(' AND ');
    sql += ` ORDER BY ${effOrder} ASC, pm.id ASC`;

    const [rows] = await db.execute(sql, params);
    const hydrated = await formatPaymentMethodsWithLocations(rows);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: singleLocId,
      payment_methods: hydrated,
    });
  } catch (error) {
    console.error('getPaymentMethods error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch payment methods.',
    });
  }
}

/**
 * POST /api/payment-methods
 * Admin endpoint: Create a new payment method.
 */
async function addPaymentMethod(req, res) {
  try {
    const businessId = req.businessId || resolveBusinessIdFromReq(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const {
      name,
      code,
      is_enabled = 1,
      display_order = 0,
      available_in = 'Both',
    } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Payment method name is required.',
      });
    }

    const normalizedChannel = normalizeChannel(available_in);
    if (!normalizedChannel || !VALID_CHANNELS.includes(normalizedChannel)) {
      return res.status(400).json({
        success: false,
        message: 'Valid selection option (POS, Smart Ordering, or Both) is required.',
      });
    }

    const trimmedName = String(name).trim();
    const cleanCode = (
      code
        ? String(code).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')
        : trimmedName.toLowerCase().replace(/[^a-z0-9]/g, '_')
    ).replace(/_+/g, '_').replace(/^_|_$/g, '') || 'payment_method';

    const enabledVal = parseEnabledFlag(is_enabled);
    const orderVal = parseInt(display_order, 10) || 0;

    if (trimmedName.toLowerCase() === 'cash' || cleanCode === 'cash') {
      return res.status(409).json({
        success: false,
        message: 'Cash is already configured as a permanent payment method.',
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

    const [existing] = await db.execute(
      'SELECT id FROM payment_methods WHERE business_id = ? AND (LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?)) LIMIT 1',
      [businessId, trimmedName, cleanCode]
    );

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'A payment method with this name or code already exists.',
      });
    }

    const [result] = await db.execute(
      'INSERT INTO payment_methods (business_id, name, code, is_permanent) VALUES (?, ?, ?, 0)',
      [businessId, trimmedName, cleanCode]
    );
    await upsertEntityLocationOverrides(
      db,
      'payment_method_locations',
      'payment_method_id',
      businessId,
      result.insertId,
      writeLocationIds.map((lid) => ({
        location_id: lid,
        values: { is_enabled: enabledVal, display_order: orderVal, available_in: normalizedChannel },
      })),
      PM_OVERRIDE_COLS
    );

    const [newRow] = await db.execute(
      `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
              COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
              COALESCE(pml_ov.display_order, 0) AS display_order,
              COALESCE(pml_ov.available_in, 'Both') AS available_in,
              pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
         FROM payment_methods pm
         LEFT JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?
        WHERE pm.id = ? AND pm.business_id = ?`,
      [writeLocationIds[0] || 0, result.insertId, businessId]
    );
    const [formatted] = await formatPaymentMethodsWithLocations(newRow);

    return res.status(201).json({
      success: true,
      message: 'Payment method created successfully.',
      payment_method: formatted,
    });
  } catch (error) {
    console.error('addPaymentMethod error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to add payment method.',
    });
  }
}

/**
 * PUT /api/payment-methods/:id
 * Admin endpoint: Update payment method details.
 */
async function updatePaymentMethod(req, res) {
  try {
    const businessId = req.businessId || resolveBusinessIdFromReq(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const { id } = req.params;
    const { name, code, is_enabled, display_order, available_in, edit_scope, update_master } = req.body;

    const [existing] = await db.execute('SELECT * FROM payment_methods WHERE id = ? AND business_id = ?', [id, businessId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Payment method not found.' });
    }
    if (!(await authorizePaymentMethodAccess(id, req))) {
      return res.status(403).json({ success: false, message: 'Payment method belongs to another business location.' });
    }

    const scope = String(edit_scope || '').trim().toLowerCase();
    const newLocationAssignments = parseNewLocationAssignments(req.body.new_location_assignments);
    const targetLocId = resolveTargetLocationIdFromReq(req);

    const ovLookupJoin = targetLocId
      ? {
          joinSql: 'LEFT JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?',
          params: [targetLocId],
        }
      : buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', req);
    const [hydratedExisting] = await db.execute(
      `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
              COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
              COALESCE(pml_ov.display_order, 0) AS display_order,
              COALESCE(pml_ov.available_in, 'Both') AS available_in,
              pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
         FROM payment_methods pm
         ${ovLookupJoin.joinSql}
        WHERE pm.id = ? AND pm.business_id = ?`,
      [...ovLookupJoin.params, id, businessId]
    );
    const current = hydratedExisting[0] || existing[0];
    const permanentCash = isPermanentCashRow(current);

    if (scope === 'assign_locations') {
      if (newLocationAssignments.length === 0) {
        return res.status(400).json({ success: false, message: 'At least one new location assignment is required.' });
      }
      let baseValues = {
        is_enabled: Number(current.is_enabled ?? 1),
        display_order: Number(current.display_order || 0),
        available_in: current.available_in || 'Both',
      };
      const baseLocId = parseInt(req.body.base_location_id, 10) || targetLocId;
      if (baseLocId) {
        const [ovRows] = await db.execute(
          'SELECT is_enabled, display_order, available_in FROM payment_method_locations WHERE payment_method_id = ? AND location_id = ? LIMIT 1',
          [id, baseLocId]
        );
        if (ovRows.length > 0) {
          baseValues = {
            is_enabled: ovRows[0].is_enabled != null ? Number(ovRows[0].is_enabled) : baseValues.is_enabled,
            display_order: ovRows[0].display_order != null ? Number(ovRows[0].display_order) : baseValues.display_order,
            available_in: ovRows[0].available_in || baseValues.available_in,
          };
        }
      }
      const applyRes = await applyLocationScopedEdit(db, {
        junctionTable: 'payment_method_locations',
        fkColumn: 'payment_method_id',
        businessId,
        entityId: id,
        currentValues: baseValues,
        newLocationAssignments,
        allowedCols: PM_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      const retOvJoin = buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', req);
      const [updatedRow] = await db.execute(
        `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
                COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
                COALESCE(pml_ov.display_order, 0) AS display_order,
                COALESCE(pml_ov.available_in, 'Both') AS available_in,
                pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
           FROM payment_methods pm
           ${retOvJoin.joinSql}
          WHERE pm.id = ? AND pm.business_id = ?`,
        [...retOvJoin.params, id, businessId]
      );
      const [formatted] = await formatPaymentMethodsWithLocations(updatedRow);
      return res.status(200).json({
        success: true,
        message: 'Payment method assigned to selected location(s) successfully.',
        payment_method: formatted,
      });
    }

    let updatedAvailableIn = current.available_in || 'Both';
    if (available_in !== undefined) {
      const normalizedChannel = normalizeChannel(available_in);
      if (!normalizedChannel || !VALID_CHANNELS.includes(normalizedChannel)) {
        return res.status(400).json({
          success: false,
          message: 'Valid selection option (POS, Smart Ordering, or Both) is required.',
        });
      }
      updatedAvailableIn = normalizedChannel;
    }

    const updatedEnabled = is_enabled !== undefined ? parseEnabledFlag(is_enabled) : current.is_enabled;
    const updatedOrder = display_order !== undefined
      ? (parseInt(display_order, 10) || 0)
      : current.display_order;

    if (scope === 'location') {
      if (!targetLocId) {
        return res.status(400).json({ success: false, message: 'Target location_id is required for location-scoped edit.' });
      }
      const locCheck = await resolveWriteLocationIds({ ...req, body: { ...req.body, location_id: targetLocId } }, { multi: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }

      if (update_master === true && !permanentCash && (name !== undefined || code !== undefined)) {
        const updatedName = name !== undefined ? String(name).trim() : current.name;
        const updatedCode = code !== undefined ? String(code).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_') : current.code;
        if (!updatedName || !updatedCode) {
          return res.status(400).json({ success: false, message: 'Payment method name and code cannot be empty.' });
        }
        const [conflicts] = await db.execute(
          'SELECT id FROM payment_methods WHERE business_id = ? AND (LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?)) AND id <> ? LIMIT 1',
          [businessId, updatedName, updatedCode, id]
        );
        if (conflicts.length > 0) {
          return res.status(409).json({ success: false, message: 'Another payment method with this name or code already exists.' });
        }
        await db.execute(
          'UPDATE payment_methods SET name = ?, code = ? WHERE id = ? AND business_id = ?',
          [updatedName, updatedCode, id, businessId]
        );
      }

      const locValues = {
        is_enabled: updatedEnabled,
        display_order: updatedOrder,
        available_in: updatedAvailableIn,
      };
      const applyRes = await applyLocationScopedEdit(db, {
        junctionTable: 'payment_method_locations',
        fkColumn: 'payment_method_id',
        businessId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: locValues,
        newLocationAssignments,
        allowedCols: PM_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }

      const [updatedRow] = await db.execute(
        `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
                COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
                COALESCE(pml_ov.display_order, 0) AS display_order,
                COALESCE(pml_ov.available_in, 'Both') AS available_in,
                pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
           FROM payment_methods pm
           LEFT JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?
          WHERE pm.id = ? AND pm.business_id = ?`,
        [targetLocId, id, businessId]
      );
      const [formatted] = await formatPaymentMethodsWithLocations(updatedRow);
      return res.status(200).json({
        success: true,
        message: 'Payment method updated for selected location.',
        payment_method: formatted,
      });
    }

    // Legacy / master edit flow
    let nextLocationIds = null;
    if (req.body?.location_ids !== undefined || req.body?.location_id !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const updatedName = name !== undefined ? String(name).trim() : current.name;
    const updatedCode = code !== undefined
      ? String(code).trim().toLowerCase().replace(/[^a-z0-9_]/g, '_')
      : current.code;

    if (!updatedName) {
      return res.status(400).json({
        success: false,
        message: 'Payment method name cannot be empty.',
      });
    }
    if (!updatedCode) {
      return res.status(400).json({
        success: false,
        message: 'Payment method code cannot be empty.',
      });
    }

    if (permanentCash) {
      if (
        updatedName.toLowerCase() !== 'cash' ||
        updatedCode.toLowerCase() !== 'cash'
      ) {
        return res.status(400).json({
          success: false,
          message: 'Cash is a permanent payment method and its name or code cannot be changed.',
        });
      }
    }

    const [conflicts] = await db.execute(
      'SELECT id FROM payment_methods WHERE business_id = ? AND (LOWER(name) = LOWER(?) OR LOWER(code) = LOWER(?)) AND id <> ? LIMIT 1',
      [businessId, updatedName, updatedCode, id]
    );
    if (conflicts.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Another payment method with this name or code already exists.',
      });
    }

    await db.execute(
      'UPDATE payment_methods SET name = ?, code = ? WHERE id = ? AND business_id = ?',
      [
        permanentCash ? 'Cash' : updatedName,
        permanentCash ? 'cash' : updatedCode,
        id,
        businessId,
      ]
    );
    if (nextLocationIds) {
      await syncEntityLocations(db, 'payment_method_locations', 'payment_method_id', businessId, id, nextLocationIds);
    }
    const locsToUpsert = nextLocationIds || await getEntityLocationIds(db, 'payment_method_locations', 'payment_method_id', id);
    if (
      locsToUpsert.length > 0 &&
      (nextLocationIds || is_enabled !== undefined || display_order !== undefined || available_in !== undefined)
    ) {
      const ovVals = {
        is_enabled: updatedEnabled,
        display_order: updatedOrder,
        available_in: updatedAvailableIn,
      };
      await upsertEntityLocationOverrides(
        db,
        'payment_method_locations',
        'payment_method_id',
        businessId,
        id,
        locsToUpsert.map((lid) => ({ location_id: lid, values: ovVals })),
        PM_OVERRIDE_COLS
      );
    }

    const retMasterOvJoin = buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', req);
    const [updatedRow] = await db.execute(
      `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
              COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
              COALESCE(pml_ov.display_order, 0) AS display_order,
              COALESCE(pml_ov.available_in, 'Both') AS available_in,
              pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
         FROM payment_methods pm
         ${retMasterOvJoin.joinSql}
        WHERE pm.id = ? AND pm.business_id = ?`,
      [...retMasterOvJoin.params, id, businessId]
    );
    const [formatted] = await formatPaymentMethodsWithLocations(updatedRow);

    return res.status(200).json({
      success: true,
      message: 'Payment method updated successfully.',
      payment_method: formatted,
    });
  } catch (error) {
    console.error('updatePaymentMethod error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update payment method.',
    });
  }
}

/**
 * PUT /api/payment-methods/:id/toggle
 * Admin endpoint: Toggle enable/disable status of a payment method (location-scoped when single location active).
 */
async function togglePaymentMethod(req, res) {
  try {
    const businessId = req.businessId || resolveBusinessIdFromReq(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const { id } = req.params;
    const { is_enabled } = req.body;

    const [existing] = await db.execute('SELECT * FROM payment_methods WHERE id = ? AND business_id = ?', [id, businessId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Payment method not found.' });
    }
    if (!(await authorizePaymentMethodAccess(id, req))) {
      return res.status(403).json({ success: false, message: 'Payment method belongs to another business location.' });
    }

    const targetLocId = resolveTargetLocationIdFromReq(req);
    let currentEnabled = 1;
    if (targetLocId) {
      const [ovRows] = await db.execute(
        'SELECT is_enabled FROM payment_method_locations WHERE payment_method_id = ? AND location_id = ? LIMIT 1',
        [id, targetLocId]
      );
      if (ovRows.length > 0 && ovRows[0].is_enabled != null) {
        currentEnabled = Number(ovRows[0].is_enabled);
      }
    } else {
      const [ovRows] = await db.execute(
        'SELECT is_enabled FROM payment_method_locations WHERE payment_method_id = ? ORDER BY location_id ASC LIMIT 1',
        [id]
      );
      if (ovRows.length > 0 && ovRows[0].is_enabled != null) {
        currentEnabled = Number(ovRows[0].is_enabled);
      }
    }

    const nextState = is_enabled !== undefined ? parseEnabledFlag(is_enabled) : (currentEnabled === 1 ? 0 : 1);

    if (targetLocId) {
      await upsertEntityLocationOverrides(
        db,
        'payment_method_locations',
        'payment_method_id',
        businessId,
        id,
        [{ location_id: targetLocId, values: { is_enabled: nextState } }],
        PM_OVERRIDE_COLS
      );
    } else {
      await db.execute(
        'UPDATE payment_method_locations SET is_enabled = ? WHERE payment_method_id = ? AND business_id = ?',
        [nextState, id, businessId]
      );
    }

    const toggleOvJoin = targetLocId
      ? {
          joinSql: 'LEFT JOIN payment_method_locations pml_ov ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?',
          params: [targetLocId],
        }
      : buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', req);
    const [updatedRow] = await db.execute(
      `SELECT pm.id, pm.business_id, pm.name, pm.code, pm.is_permanent,
              COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
              COALESCE(pml_ov.display_order, 0) AS display_order,
              COALESCE(pml_ov.available_in, 'Both') AS available_in,
              pm.created_at, COALESCE(pml_ov.updated_at, pm.updated_at) AS updated_at
         FROM payment_methods pm
         ${toggleOvJoin.joinSql}
        WHERE pm.id = ? AND pm.business_id = ?`,
      [...toggleOvJoin.params, id, businessId]
    );
    const [formatted] = await formatPaymentMethodsWithLocations(updatedRow);

    return res.status(200).json({
      success: true,
      message: `Payment method ${nextState === 1 ? 'enabled' : 'disabled'} successfully.`,
      payment_method: formatted,
    });
  } catch (error) {
    console.error('togglePaymentMethod error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to toggle payment method.',
    });
  }
}

/**
 * DELETE /api/payment-methods/:id
 * Admin endpoint: Delete a payment method (Permanent Cash cannot be deleted).
 */
async function deletePaymentMethod(req, res) {
  try {
    const businessId = req.businessId || resolveBusinessIdFromReq(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const { id } = req.params;

    const [existing] = await db.execute('SELECT * FROM payment_methods WHERE id = ? AND business_id = ?', [id, businessId]);
    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Payment method not found.' });
    }
    if (!(await authorizePaymentMethodAccess(id, req))) {
      return res.status(403).json({ success: false, message: 'Payment method belongs to another business location.' });
    }

    if (isPermanentCashRow(existing[0])) {
      return res.status(403).json({
        success: false,
        message: 'Cash is a permanent payment method and cannot be deleted.',
      });
    }

    await db.execute('DELETE FROM payment_method_locations WHERE payment_method_id = ?', [id]);
    await db.execute('DELETE FROM payment_methods WHERE id = ? AND business_id = ?', [id, businessId]);

    return res.status(200).json({
      success: true,
      message: 'Payment method deleted successfully.',
    });
  } catch (error) {
    console.error('deletePaymentMethod error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete payment method.',
    });
  }
}

module.exports = {
  getPaymentMethods,
  addPaymentMethod,
  updatePaymentMethod,
  togglePaymentMethod,
  deletePaymentMethod,
};
