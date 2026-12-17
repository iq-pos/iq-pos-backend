const db = require('../config/db');
const { seedDefaultSettingsForLocation } = require('../config/ensureSchema');
const { toDateString } = require('../utils/license');
const {
  LOCATION_SELECT_FIELDS,
  getDefaultLocationForBusiness,
  getAuthorizedLocationsForUser,
} = require('../utils/locationValidator');
const {
  extractValidLatLngPair,
  validateCoordinatePairInput,
} = require('../utils/geoValidator');

function sanitizeLocationCode(rawCode, fallbackName = '') {
  const base = String(rawCode || fallbackName || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '')
    .slice(0, 24);
  if (base) return base;
  return 'LOC' + String(Date.now()).slice(-6);
}

function formatLocationRow(row, counts = {}) {
  const c = counts[Number(row.id)] || {};
  const coords = extractValidLatLngPair(row.latitude, row.longitude);
  return {
    id: Number(row.id),
    business_id: row.business_id,
    location_code: row.location_code,
    name: row.name,
    email: row.email || null,
    phone: row.phone || null,
    address: row.address || null,
    addr_line1: row.addr_line1 || null,
    addr_line2: row.addr_line2 || null,
    city: row.city || null,
    state: row.state || null,
    postal_code: row.postal_code || null,
    country: row.country || null,
    latitude: coords.latitude,
    longitude: coords.longitude,
    timezone: row.timezone || 'UTC',
    is_default: Boolean(row.is_default),
    status: row.status || 'Active',
    expiration_date: toDateString(row.expiration_date),
    renewal_date: toDateString(row.renewal_date),
    renewal_status: row.renewal_status || 'None',
    module_dine_in: Boolean(row.module_dine_in),
    module_quick_sale: true,
    module_analytics_dashboard: Boolean(row.module_analytics_dashboard),
    module_printers: Boolean(row.module_printers),
    module_barcode: Boolean(row.module_barcode),
    module_email_configuration: Boolean(row.module_email_configuration),
    module_stock_management: Boolean(row.module_stock_management),
    module_smart_ordering: Boolean(row.module_smart_ordering),
    module_sales_commission: Boolean(row.module_sales_commission),
    module_product_tax: Boolean(row.module_product_tax),
    terminals_count: Number(c.terminals_count || 0),
    tables_count: Number(c.tables_count || 0),
    staff_count: Number(c.staff_count || 0),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

async function fetchLocationCounts(businessId) {
  const counts = {};
  const bump = (locId, key, val) => {
    const id = Number(locId);
    if (!id) return;
    if (!counts[id]) counts[id] = { terminals_count: 0, tables_count: 0, staff_count: 0 };
    counts[id][key] = Number(val || 0);
  };

  try {
    const [termRows] = await db.execute(
      `SELECT location_id, COUNT(*) AS cnt
         FROM terminals
        WHERE business_id = ? AND location_id IS NOT NULL
        GROUP BY location_id`,
      [businessId]
    );
    for (const r of termRows) bump(r.location_id, 'terminals_count', r.cnt);
  } catch (_) {}

  try {
    const [tblRows] = await db.execute(
      `SELECT location_id, COUNT(*) AS cnt
         FROM tables
        WHERE business_id = ? AND location_id IS NOT NULL
        GROUP BY location_id`,
      [businessId]
    );
    for (const r of tblRows) bump(r.location_id, 'tables_count', r.cnt);
  } catch (_) {}

  try {
    const [usrRows] = await db.execute(
      `SELECT ul.location_id, COUNT(DISTINCT ul.user_id) AS cnt
         FROM user_locations ul
         INNER JOIN users u ON u.id = ul.user_id
        WHERE ul.business_id = ? AND u.role = 'Staff'
        GROUP BY ul.location_id`,
      [businessId]
    );
    for (const r of usrRows) bump(r.location_id, 'staff_count', r.cnt);
  } catch (_) {}

  return counts;
}

/**
 * GET /api/locations
 */
async function getLocations(req, res) {
  try {
    const businessId = req.businessId;
    const isStaff = Boolean(req.user && req.user.role === 'Staff');
    const includeInactive = req.query.include_inactive !== 'false' && !isStaff;

    const defLoc = await getDefaultLocationForBusiness(businessId, db);
    const rows = await getAuthorizedLocationsForUser(businessId, req.user, db, { includeInactive });
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim();

    const filtered = rows.filter((r) => {
      if (statusFilter && (statusFilter === 'Active' || statusFilter === 'Inactive') && r.status !== statusFilter) {
        return false;
      }
      if (search) {
        const hay = `${r.name || ''} ${r.location_code || ''} ${r.city || ''} ${r.address || ''} ${r.phone || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const counts = await fetchLocationCounts(businessId);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      default_location_id: defLoc ? Number(defLoc.id) : null,
      locations: filtered.map((r) => formatLocationRow(r, counts)),
    });
  } catch (error) {
    console.error('getLocations error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load locations.' });
  }
}

/**
 * GET /api/locations/:id
 */
async function getLocationById(req, res) {
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    const authorized = await getAuthorizedLocationsForUser(businessId, req.user, db, {
      includeInactive: !(req.user && req.user.role === 'Staff'),
    });
    const match = authorized.find((l) => Number(l.id) === locId);
    if (!match) {
      return res.status(404).json({ success: false, message: 'Location not found or access denied.' });
    }

    const counts = await fetchLocationCounts(businessId);
    return res.status(200).json({
      success: true,
      location: formatLocationRow(match, counts),
    });
  } catch (error) {
    console.error('getLocationById error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load location.' });
  }
}

/**
 * POST /api/locations
 */
async function createLocation(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, message: 'Location name is required.' });
    }

    const rawCode = String(body.location_code || '').trim();
    const locationCode = rawCode ? sanitizeLocationCode(rawCode, name) : sanitizeLocationCode(name);
    const status = body.status === 'Inactive' ? 'Inactive' : 'Active';
    const wantDefault = body.is_default === true || body.is_default === 1 || body.is_default === '1';

    if (wantDefault && status !== 'Active') {
      return res.status(400).json({
        success: false,
        message: 'Default location must have Active status.',
      });
    }

    let latVal = null;
    let lngVal = null;
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(body.latitude, body.longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      latVal = coordCheck.latitude;
      lngVal = coordCheck.longitude;
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    // Check duplicates inside business
    const [dupRows] = await conn.execute(
      `SELECT id, name, location_code
         FROM locations
        WHERE business_id = ? AND (LOWER(name) = LOWER(?) OR LOWER(location_code) = LOWER(?))
        LIMIT 1`,
      [businessId, name, locationCode]
    );
    if (dupRows.length > 0) {
      await conn.rollback();
      const hit = dupRows[0];
      const conflictField = hit.name.toLowerCase() === name.toLowerCase() ? 'location name' : 'location code';
      return res.status(409).json({
        success: false,
        message: `A location with this ${conflictField} already exists for your business.`,
      });
    }

    const [[cntRow]] = await conn.execute(
      'SELECT COUNT(*) AS cnt FROM locations WHERE business_id = ?',
      [businessId]
    );
    const isDefault = wantDefault || Number(cntRow?.cnt || 0) === 0 ? 1 : 0;

    if (isDefault === 1) {
      await conn.execute('UPDATE locations SET is_default = 0 WHERE business_id = ?', [businessId]);
    }

    const [ins] = await conn.execute(
      `INSERT INTO locations
         (business_id, location_code, name, email, phone, address, addr_line1, addr_line2,
          city, state, postal_code, country, latitude, longitude, timezone, is_default, status,
          expiration_date, renewal_date, renewal_status,
          module_dine_in, module_quick_sale, module_analytics_dashboard,
          module_printers, module_barcode, module_email_configuration,
          module_stock_management, module_smart_ordering, module_sales_commission, module_product_tax)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 'None', 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)`,
      [
        businessId,
        locationCode,
        name,
        body.email ? String(body.email).trim() : null,
        body.phone ? String(body.phone).trim() : null,
        body.address ? String(body.address).trim() : null,
        body.addr_line1 ? String(body.addr_line1).trim() : null,
        body.addr_line2 ? String(body.addr_line2).trim() : null,
        body.city ? String(body.city).trim() : null,
        body.state ? String(body.state).trim() : null,
        body.postal_code ? String(body.postal_code).trim() : null,
        body.country ? String(body.country).trim() : null,
        latVal,
        lngVal,
        body.timezone ? String(body.timezone).trim() : 'UTC',
        isDefault,
        status,
      ]
    );

    const newLocId = ins.insertId;

    if (isDefault === 1) {
      await conn.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [
        newLocId,
        businessId,
      ]);
    }

    // Initialize per-location settings, module permissions, and commission config
    await seedDefaultSettingsForLocation(businessId, newLocId, conn);

    // Ensure permanent Cash payment method is enabled at this new location
    await conn.execute(
      `INSERT IGNORE INTO payment_method_locations
         (business_id, payment_method_id, location_id, is_enabled, display_order, available_in)
       SELECT pm.business_id, pm.id, ?,
              COALESCE((SELECT pml.is_enabled FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id ORDER BY pml.location_id ASC LIMIT 1), 1),
              COALESCE((SELECT pml.display_order FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id ORDER BY pml.location_id ASC LIMIT 1), 1),
              COALESCE((SELECT pml.available_in FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id ORDER BY pml.location_id ASC LIMIT 1), 'Both')
         FROM payment_methods pm
        WHERE pm.business_id = ? AND pm.is_permanent = 1`,
      [newLocId, businessId]
    );

    // Assign existing business-level individual taxes to this new location
    await conn.execute(
      `INSERT IGNORE INTO tax_locations
         (business_id, tax_id, location_id, percentage, status)
       SELECT t.business_id, t.id, ?,
              COALESCE((SELECT tl.percentage FROM tax_locations tl WHERE tl.tax_id = t.id ORDER BY tl.location_id ASC LIMIT 1), 0.0000),
              COALESCE((SELECT tl.status FROM tax_locations tl WHERE tl.tax_id = t.id ORDER BY tl.location_id ASC LIMIT 1), 'Active')
         FROM taxes t
        WHERE t.business_id = ?`,
      [newLocId, businessId]
    );

    await conn.commit();

    const [createdRows] = await db.execute(
      `SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? LIMIT 1`,
      [newLocId]
    );

    return res.status(201).json({
      success: true,
      message: `Location "${name}" created successfully.`,
      location: formatLocationRow(createdRows[0]),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('createLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create location.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * PUT /api/locations/:id
 */
async function updateLocation(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, message: 'Location name is required.' });
    }

    let latVal = null;
    let lngVal = null;
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(body.latitude, body.longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      latVal = coordCheck.latitude;
      lngVal = coordCheck.longitude;
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [existingRows] = await conn.execute(
      `SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? AND business_id = ? LIMIT 1`,
      [locId, businessId]
    );
    if (existingRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Location not found.' });
    }
    const existing = existingRows[0];

    const rawCode = body.location_code !== undefined ? String(body.location_code).trim() : existing.location_code;
    const locationCode = sanitizeLocationCode(rawCode, name);
    const status = body.status === 'Inactive' ? 'Inactive' : (body.status === 'Active' ? 'Active' : existing.status);
    const wantDefault = body.is_default === true || body.is_default === 1 || body.is_default === '1';
    const nextIsDefault = body.is_default !== undefined ? (wantDefault ? 1 : 0) : Number(existing.is_default);

    if (Number(existing.is_default) === 1 && nextIsDefault === 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Cannot remove default status directly. Set another Active location as default instead.',
      });
    }
    if (nextIsDefault === 1 && status !== 'Active') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'The default location cannot be deactivated. Switch default location first.',
      });
    }

    const [dupRows] = await conn.execute(
      `SELECT id, name, location_code
         FROM locations
        WHERE business_id = ? AND id <> ? AND (LOWER(name) = LOWER(?) OR LOWER(location_code) = LOWER(?))
        LIMIT 1`,
      [businessId, locId, name, locationCode]
    );
    if (dupRows.length > 0) {
      await conn.rollback();
      const hit = dupRows[0];
      const conflictField = hit.name.toLowerCase() === name.toLowerCase() ? 'location name' : 'location code';
      return res.status(409).json({
        success: false,
        message: `Another location with this ${conflictField} already exists.`,
      });
    }

    if (nextIsDefault === 1 && Number(existing.is_default) !== 1) {
      await conn.execute('UPDATE locations SET is_default = 0 WHERE business_id = ? AND id <> ?', [businessId, locId]);
    }

    let nextLat = existing.latitude != null ? Number(existing.latitude) : null;
    let nextLng = existing.longitude != null ? Number(existing.longitude) : null;
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(body.latitude, body.longitude);
      if (!coordCheck.valid) {
        await conn.rollback();
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      nextLat = coordCheck.latitude;
      nextLng = coordCheck.longitude;
    }

    await conn.execute(
      `UPDATE locations
          SET location_code = ?,
              name = ?,
              email = ?,
              phone = ?,
              address = ?,
              addr_line1 = ?,
              addr_line2 = ?,
              city = ?,
              state = ?,
              postal_code = ?,
              country = ?,
              latitude = ?,
              longitude = ?,
              timezone = ?,
              is_default = ?,
              status = ?
        WHERE id = ? AND business_id = ?`,
      [
        locationCode,
        name,
        body.email !== undefined ? (String(body.email || '').trim() || null) : existing.email,
        body.phone !== undefined ? (String(body.phone || '').trim() || null) : existing.phone,
        body.address !== undefined ? (String(body.address || '').trim() || null) : existing.address,
        body.addr_line1 !== undefined ? (String(body.addr_line1 || '').trim() || null) : existing.addr_line1,
        body.addr_line2 !== undefined ? (String(body.addr_line2 || '').trim() || null) : existing.addr_line2,
        body.city !== undefined ? (String(body.city || '').trim() || null) : existing.city,
        body.state !== undefined ? (String(body.state || '').trim() || null) : existing.state,
        body.postal_code !== undefined ? (String(body.postal_code || '').trim() || null) : existing.postal_code,
        body.country !== undefined ? (String(body.country || '').trim() || null) : existing.country,
        nextLat,
        nextLng,
        body.timezone !== undefined ? (String(body.timezone || '').trim() || 'UTC') : existing.timezone,
        nextIsDefault,
        status,
        locId,
        businessId,
      ]
    );

    if (nextIsDefault === 1) {
      await conn.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [
        locId,
        businessId,
      ]);
    }

    await conn.commit();

    const [updatedRows] = await db.execute(
      `SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? LIMIT 1`,
      [locId]
    );
    const counts = await fetchLocationCounts(businessId);
    return res.status(200).json({
      success: true,
      message: `Location "${name}" updated successfully.`,
      location: formatLocationRow(updatedRows[0], counts),
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('updateLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update location.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * PATCH /api/locations/:id/status
 */
async function updateLocationStatus(req, res) {
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    const status = req.body?.status;
    if (!Number.isFinite(locId) || locId <= 0 || !['Active', 'Inactive'].includes(status)) {
      return res.status(400).json({ success: false, message: 'Valid location ID and status (Active/Inactive) required.' });
    }

    const [rows] = await db.execute(
      'SELECT id, name, is_default, status FROM locations WHERE id = ? AND business_id = ? LIMIT 1',
      [locId, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Location not found.' });
    }
    if (Number(rows[0].is_default) === 1 && status === 'Inactive') {
      return res.status(400).json({
        success: false,
        message: 'The default location cannot be deactivated. Set another Active location as default first.',
      });
    }

    await db.execute('UPDATE locations SET status = ? WHERE id = ? AND business_id = ?', [status, locId, businessId]);
    return res.status(200).json({
      success: true,
      message: `Location "${rows[0].name}" marked ${status}.`,
    });
  } catch (error) {
    console.error('updateLocationStatus error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update location status.' });
  }
}

/**
 * PATCH /api/locations/:id/default
 */
async function setDefaultLocation(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    let latVal = null;
    let lngVal = null;
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(body.latitude, body.longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      latVal = coordCheck.latitude;
      lngVal = coordCheck.longitude;
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, name, status FROM locations WHERE id = ? AND business_id = ? LIMIT 1',
      [locId, businessId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Location not found.' });
    }
    if (rows[0].status !== 'Active') {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Only an Active location can be set as default.',
      });
    }

    await conn.execute('UPDATE locations SET is_default = 0 WHERE business_id = ?', [businessId]);
    await conn.execute('UPDATE locations SET is_default = 1 WHERE id = ? AND business_id = ?', [locId, businessId]);
    await conn.execute('UPDATE businesses SET default_location_id = ? WHERE business_id = ?', [locId, businessId]);
    await conn.commit();

    return res.status(200).json({
      success: true,
      message: `"${rows[0].name}" is now the default location.`,
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('setDefaultLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to set default location.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * DELETE /api/locations/:id
 */
async function deleteLocation(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    let latVal = null;
    let lngVal = null;
    if (body.latitude !== undefined || body.longitude !== undefined) {
      const coordCheck = validateCoordinatePairInput(body.latitude, body.longitude);
      if (!coordCheck.valid) {
        return res.status(400).json({ success: false, message: coordCheck.message });
      }
      latVal = coordCheck.latitude;
      lngVal = coordCheck.longitude;
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [rows] = await conn.execute(
      'SELECT id, name, is_default FROM locations WHERE id = ? AND business_id = ? LIMIT 1',
      [locId, businessId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Location not found.' });
    }
    if (Number(rows[0].is_default) === 1) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Cannot delete the default location. Set another location as default first.',
      });
    }

    const [[totalRow]] = await conn.execute('SELECT COUNT(*) AS cnt FROM locations WHERE business_id = ?', [businessId]);
    if (Number(totalRow?.cnt || 0) <= 1) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'At least one location must remain for the business.' });
    }

    // Protect operational history
    const refChecks = [
      ['orders', 'sales orders'],
      ['transactions', 'active transactions'],
      ['delivery_orders', 'delivery orders'],
      ['cash_shifts', 'cash shifts'],
      ['terminals', 'terminals'],
      ['floors', 'floors'],
      ['printers', 'printers'],
    ];
    for (const [tbl, label] of refChecks) {
      const [[hit]] = await conn.execute(
        `SELECT COUNT(*) AS cnt FROM \`${tbl}\` WHERE business_id = ? AND location_id = ?`,
        [businessId, locId]
      );
      if (Number(hit?.cnt || 0) > 0) {
        await conn.rollback();
        return res.status(409).json({
          success: false,
          message: `Cannot delete location "${rows[0].name}" because it has existing ${label}. Deactivate it instead.`,
        });
      }
    }

    // Clean up config & multi-location mappings pointing solely to this unused location
    const cleanupTables = [
      'category_locations',
      'product_locations',
      'modifier_locations',
      'modifier_set_locations',
      'coupon_locations',
      'commission_group_locations',
      'payment_method_locations',
      'tax_locations',
      'tax_group_locations',
      'printer_group_locations',
      'user_locations',
      'smart_order_image_locations',
      'delivery_partners',
      'delivery_configurations',
      'delivery_banners',
      'settings',
      'pos_modules',
      'sales_commission_configs',
    ];
    for (const t of cleanupTables) {
      await conn.execute(`DELETE FROM \`${t}\` WHERE business_id = ? AND location_id = ?`, [businessId, locId]);
    }

    await conn.execute('DELETE FROM locations WHERE id = ? AND business_id = ?', [locId, businessId]);
    await conn.commit();

    return res.status(200).json({
      success: true,
      message: `Location "${rows[0].name}" deleted successfully.`,
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('deleteLocation error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete location.' });
  } finally {
    if (conn) conn.release();
  }
}

/**
 * GET /api/locations/:id/coordinates
 */
async function getLocationCoordinates(req, res) {
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    const authorized = await getAuthorizedLocationsForUser(businessId, req.user, db, {
      includeInactive: !(req.user && req.user.role === 'Staff'),
    });
    const match = authorized.find((l) => Number(l.id) === locId);
    if (!match) {
      return res.status(404).json({ success: false, message: 'Location not found or access denied.' });
    }

    const coords = extractValidLatLngPair(match.latitude, match.longitude);
    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: Number(match.id),
      latitude: coords.latitude,
      longitude: coords.longitude,
      location: formatLocationRow(match),
    });
  } catch (error) {
    console.error('getLocationCoordinates error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load location coordinates.' });
  }
}

/**
 * PUT / PATCH /api/locations/:id/coordinates
 * Admin-only update of latitude & longitude on the existing `locations` record.
 */
async function updateLocationCoordinates(req, res) {
  try {
    const businessId = req.businessId;
    const locId = parseInt(req.params.id, 10);
    if (!Number.isFinite(locId) || locId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid location ID.' });
    }

    if (req.user && req.user.business_id && String(req.user.business_id).trim() !== String(businessId).trim()) {
      return res.status(403).json({ success: false, message: 'Access denied for this business.' });
    }

    const coordCheck = validateCoordinatePairInput(req.body?.latitude, req.body?.longitude);
    if (!coordCheck.valid) {
      return res.status(400).json({ success: false, message: coordCheck.message });
    }

    const [existingRows] = await db.execute(
      `SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? AND business_id = ? LIMIT 1`,
      [locId, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Business location not found.' });
    }

    await db.execute(
      'UPDATE locations SET latitude = ?, longitude = ? WHERE id = ? AND business_id = ?',
      [coordCheck.latitude, coordCheck.longitude, locId, businessId]
    );

    const [updatedRows] = await db.execute(
      `SELECT ${LOCATION_SELECT_FIELDS} FROM locations WHERE id = ? AND business_id = ? LIMIT 1`,
      [locId, businessId]
    );
    const counts = await fetchLocationCounts(businessId);
    const formatted = formatLocationRow(updatedRows[0], counts);

    return res.status(200).json({
      success: true,
      message: 'Business location coordinates saved successfully.',
      business_id: businessId,
      location_id: formatted.id,
      latitude: formatted.latitude,
      longitude: formatted.longitude,
      location: formatted,
    });
  } catch (error) {
    console.error('updateLocationCoordinates error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save location coordinates.' });
  }
}

module.exports = {
  getLocations,
  getLocationById,
  getLocationCoordinates,
  createLocation,
  updateLocation,
  updateLocationCoordinates,
  updateLocationStatus,
  setDefaultLocation,
  deleteLocation,
};
