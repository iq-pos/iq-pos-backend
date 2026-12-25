const QRCode = require('qrcode');
const db = require('../config/db');
const socket = require('../socket');
const {
  createDynamicQrToken,
  buildDynamicTableQrUrl,
} = require('../services/dynamicQrService');
const { getBusinessQrOrderType } = require('../utils/qrOrderTypeHelper');
const {
  DEFAULT_SMART_ORDERING_BASE_URL,
  normalizeSmartOrderingBaseUrl,
} = require('../utils/customerSettingsHelper');
const {
  extractRawLocationId,
  isAllLocationsToken,
  buildLocationFilterSql,
  validateLocationIdsForBusiness,
} = require('../utils/locationValidator');

/** Get configured base URL for Smart Ordering */
async function getBaseSmartOrderingUrl(businessId, locationId = null) {
  try {
    if (locationId && Number.isFinite(Number(locationId)) && Number(locationId) > 0) {
      const [locRows] = await db.execute(
        'SELECT setting_value FROM settings WHERE setting_key = ? AND business_id = ? AND location_id = ? LIMIT 1',
        ['smart_ordering_base_url', businessId, Number(locationId)]
      );
      if (locRows.length > 0 && locRows[0].setting_value) {
        return normalizeSmartOrderingBaseUrl(locRows[0].setting_value);
      }
    }
    const [rows] = await db.execute(
      'SELECT setting_value FROM settings WHERE setting_key = ? AND business_id = ? LIMIT 1',
      ['smart_ordering_base_url', businessId]
    );
    if (rows.length > 0 && rows[0].setting_value) {
      return normalizeSmartOrderingBaseUrl(rows[0].setting_value);
    }
  } catch (_) { }
  return DEFAULT_SMART_ORDERING_BASE_URL;
}

/** Helper to construct Table QR URL with tableId, business_id, and location_id */
function buildTableQrUrl(baseUrl, tableId, businessId, locationId = null) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const bizParam = businessId ? `&business_id=${encodeURIComponent(businessId)}` : '';
  const parsedLoc = locationId != null ? parseInt(locationId, 10) : NaN;
  const locParam = Number.isFinite(parsedLoc) && parsedLoc > 0 ? `&location_id=${parsedLoc}` : '';
  return `${cleanBase}/?tableId=${tableId}${bizParam}${locParam}`;
}

// POST /api/tables - Add Table
async function addTable(req, res) {
  try {
    let businessId =
      req.businessId ||
      req.user?.business_id ||
      req.query?.business_id ||
      req.body?.business_id ||
      req.headers?.['x-business-id'];
    const {
      floor_id,
      table_name,
      status = 'Available',
      pax = 0,
      shape = 'Square',
      width,
      height,
      position_x,
      position_y,
    } = req.body;

    if (!floor_id || isNaN(parseInt(floor_id, 10))) {
      return res.status(400).json({
        success: false,
        message: 'Valid floor_id is required.',
      });
    }

    if (!businessId) {
      const [flBiz] = await db.execute('SELECT business_id FROM floors WHERE id = ? LIMIT 1', [parseInt(floor_id, 10)]);
      if (flBiz.length > 0 && flBiz[0].business_id) {
        businessId = String(flBiz[0].business_id).trim();
      }
    }

    if (!table_name || String(table_name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Table name/number is required.',
      });
    }

    let paxCount = 0;
    if (pax !== undefined && pax !== null && String(pax).trim() !== '') {
      const parsedPax = parseInt(pax, 10);
      if (isNaN(parsedPax) || parsedPax < 0) {
        return res.status(400).json({
          success: false,
          message: 'Pax count must be a non-negative number.',
        });
      }
      paxCount = parsedPax;
    }

    const fid = parseInt(floor_id, 10);
    const name = String(table_name).trim();
    const tableStatus = ['Reserved', 'Completed'].includes(status) ? status : 'Available';

    // Shape & Dimensions validation
    const allowedShapes = ['Square', 'Rectangle', 'Circle'];
    const tableShape = allowedShapes.includes(shape) ? shape : 'Square';

    const defaultWidth = tableShape === 'Rectangle' ? 140.0 : 100.0;
    const defaultHeight = tableShape === 'Rectangle' ? 90.0 : 100.0;

    const tWidth = width !== undefined && !isNaN(parseFloat(width)) && parseFloat(width) > 0
      ? parseFloat(width)
      : defaultWidth;
    const tHeight = height !== undefined && !isNaN(parseFloat(height)) && parseFloat(height) > 0
      ? parseFloat(height)
      : defaultHeight;
    const posX = position_x !== undefined && !isNaN(parseFloat(position_x))
      ? parseFloat(position_x)
      : 0.0;
    const posY = position_y !== undefined && !isNaN(parseFloat(position_y))
      ? parseFloat(position_y)
      : 0.0;

    // Verify floor exists for this business & resolve authorized location
    const [floor] = await db.execute(
      'SELECT id, location_id FROM floors WHERE id = ? AND business_id = ?',
      [fid, businessId]
    );
    if (floor.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Floor not found for this business.',
      });
    }
    const rawExplicitLoc = extractRawLocationId(req);
    if (isAllLocationsToken(rawExplicitLoc)) {
      return res.status(400).json({
        success: false,
        message: 'Please select a specific location before creating a table.',
      });
    }
    const targetLocationId = floor[0].location_id != null
      ? Number(floor[0].location_id)
      : (req.locationId || null);
    if (rawExplicitLoc !== null && rawExplicitLoc !== undefined && String(rawExplicitLoc).trim() !== '') {
      const explicitParsed = parseInt(rawExplicitLoc, 10);
      if (targetLocationId && Number.isFinite(explicitParsed) && explicitParsed !== targetLocationId) {
        return res.status(400).json({
          success: false,
          message: 'Selected floor belongs to a different business location.',
        });
      }
    }
    if (targetLocationId) {
      const locCheck = await validateLocationIdsForBusiness(businessId, targetLocationId, {
        requireActive: true,
        user: req.user,
      });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({
          success: false,
          message: locCheck.message,
        });
      }
    }

    const [result] = await db.execute(
      `INSERT INTO tables (floor_id, table_name, status, shape, position_x, position_y, width, height, pax, business_id, location_id) 
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [fid, name, tableStatus, tableShape, posX, posY, tWidth, tHeight, paxCount, businessId, targetLocationId]
    );

    const [newTable] = await db.execute(
      `SELECT t.*, f.name AS floor_name 
       FROM tables t 
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ?`,
      [result.insertId, businessId]
    );

    const baseUrl = await getBaseSmartOrderingUrl(businessId, targetLocationId);
    const qrTargetUrl = buildTableQrUrl(baseUrl, result.insertId, businessId, targetLocationId);
    let qrDataUrl = null;
    try {
      qrDataUrl = await QRCode.toDataURL(qrTargetUrl, {
        width: 320,
        margin: 2,
        color: { dark: '#111827', light: '#FFFFFF' },
      });
    } catch (qrErr) {
      console.error('QR generation error:', qrErr);
    }

    const tableObj = {
      ...newTable[0],
      qr_url: qrTargetUrl,
      qr_data_url: qrDataUrl,
    };

    return res.status(201).json({
      success: true,
      message: 'Table created successfully.',
      table: tableObj,
    });
  } catch (error) {
    console.error('addTable error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

function resolveTableBusinessId(req) {
  return (
    req?.businessId ||
    req?.user?.business_id ||
    req?.query?.business_id ||
    req?.body?.business_id ||
    req?.headers?.['x-business-id'] ||
    ''
  );
}

// GET /api/tables - Get Tables (Filter by business_id and optional floor_id)
async function getTables(req, res) {
  try {
    let businessId = resolveTableBusinessId(req);
    const floor_id = req?.query?.floor_id;
    if (!businessId && floor_id && !isNaN(parseInt(floor_id, 10))) {
      const [flBiz] = await db.execute('SELECT business_id FROM floors WHERE id = ? LIMIT 1', [parseInt(floor_id, 10)]);
      if (flBiz[0]?.business_id) businessId = String(flBiz[0].business_id).trim();
    }

    const locFilter = buildLocationFilterSql('t.location_id', req);

    let sql = `
      SELECT t.*, f.name AS floor_name,
             (SELECT COUNT(*) FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn')) > 0 AS has_active_order,
             (SELECT o.id FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_id,
             (SELECT o.order_number FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_number
      FROM tables t 
      JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
      WHERE t.business_id = ? AND ${locFilter.clause}
    `;
    const params = [businessId, ...locFilter.params];

    if (floor_id && !isNaN(parseInt(floor_id, 10))) {
      sql += ' AND t.floor_id = ?';
      params.push(parseInt(floor_id, 10));
    }

    sql += ' ORDER BY t.id ASC';

    const locForSettings = req.locationScope === 'single' ? req.locationId : null;
    const [tables] = await db.execute(sql, params);
    const [baseUrl, qrOrderType] = await Promise.all([
      getBaseSmartOrderingUrl(businessId, locForSettings),
      getBusinessQrOrderType(businessId, locForSettings),
    ]);

    const formatted = tables.map((t) => ({
      ...t,
      business_id: businessId,
      pax: parseInt(t.pax || 0, 10),
      has_active_order: Boolean(t.has_active_order),
      qr_url: buildTableQrUrl(baseUrl, t.id, businessId, t.location_id || null),
    }));

    return res.status(200).json({
      success: true,
      business_id: businessId,
      order_type: qrOrderType,
      qr_order_type: qrOrderType,
      tables: formatted,
    });
  } catch (error) {
    console.error('getTables error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/tables/:id - Single Table Info
async function getTableById(req, res) {
  try {
    let businessId = resolveTableBusinessId(req);
    const { id } = req.params;
    const tableId = parseInt(id, 10);
    if (isNaN(tableId)) {
      return res.status(400).json({ success: false, message: 'Invalid table ID.' });
    }
    if (!businessId) {
      const [tbRow] = await db.execute('SELECT business_id FROM tables WHERE id = ? LIMIT 1', [tableId]);
      if (tbRow[0]?.business_id) businessId = String(tbRow[0].business_id).trim();
    }

    const enforceLoc = Boolean(req.user || extractRawLocationId(req) !== null);
    const locFilter = enforceLoc ? buildLocationFilterSql('t.location_id', req) : { clause: '1=1', params: [] };

    const [rows] = await db.execute(
      `SELECT t.*, f.name AS floor_name,
              (SELECT COUNT(*) FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn')) > 0 AS has_active_order,
              (SELECT o.id FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_id,
              (SELECT o.order_number FROM transactions o WHERE o.table_id = t.id AND o.business_id = t.business_id AND o.order_type = 'DineIn' AND o.order_status IN ('Pending', 'KitchenIn') ORDER BY o.id DESC LIMIT 1) AS active_order_number
       FROM tables t 
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ? AND ${locFilter.clause} LIMIT 1`,
      [tableId, businessId, ...locFilter.params]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Table #${tableId} not found for this business.`,
      });
    }

    const table = rows[0];
    const baseUrl = await getBaseSmartOrderingUrl(businessId, table.location_id || null);
    const qrTargetUrl = buildTableQrUrl(baseUrl, tableId, businessId, table.location_id || null);

    return res.status(200).json({
      success: true,
      table: {
        ...table,
        business_id: businessId,
        pax: parseInt(table.pax || 0, 10),
        has_active_order: Boolean(table.has_active_order),
        qr_url: qrTargetUrl,
      },
    });
  } catch (error) {
    console.error('getTableById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/tables/:id/qr - Generate & Return QR code image data
async function getTableQR(req, res) {
  try {
    const businessId = resolveTableBusinessId(req);
    const { id } = req.params;
    const tableId = parseInt(id, 10);
    if (isNaN(tableId)) {
      return res.status(400).json({ success: false, message: 'Invalid table ID.' });
    }

    const enforceLoc = Boolean(req.user || extractRawLocationId(req) !== null);
    const locFilter = enforceLoc ? buildLocationFilterSql('t.location_id', req) : { clause: '1=1', params: [] };

    const [rows] = await db.execute(
      `SELECT t.*, f.name AS floor_name 
       FROM tables t 
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ? AND ${locFilter.clause} LIMIT 1`,
      [tableId, businessId, ...locFilter.params]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Table #${tableId} not found for this business.`,
      });
    }

    const table = rows[0];
    const baseUrl = await getBaseSmartOrderingUrl(businessId, table.location_id || null);
    const qrTargetUrl = buildTableQrUrl(baseUrl, table.id, businessId, table.location_id || null);

    const qrDataUrl = await QRCode.toDataURL(qrTargetUrl, {
      width: 400,
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    const qrSvg = await QRCode.toString(qrTargetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    return res.status(200).json({
      success: true,
      table_id: table.id,
      table_name: table.table_name,
      floor_name: table.floor_name,
      business_id: businessId,
      qr_url: qrTargetUrl,
      qr_data_url: qrDataUrl,
      qr_svg: qrSvg,
    });
  } catch (error) {
    console.error('getTableQR error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate table QR code.',
    });
  }
}

// POST /api/tables/:id/dynamic-qr - Generate single-session Dynamic QR token & URL for Dine-In Cart
async function createDynamicTableQR(req, res) {
  try {
    const businessId = String(resolveTableBusinessId(req)).trim();
    if (!businessId) {
      return res.status(400).json({ success: false, message: 'Business ID is required.' });
    }

    const { id } = req.params;
    const tableId = parseInt(id, 10);
    if (isNaN(tableId) || tableId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid table ID.' });
    }

    const enforceLoc = Boolean(req.user || extractRawLocationId(req) !== null);
    const locFilter = enforceLoc ? buildLocationFilterSql('t.location_id', req) : { clause: '1=1', params: [] };

    const [rows] = await db.execute(
      `SELECT t.*, f.name AS floor_name
       FROM tables t
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ? AND ${locFilter.clause} LIMIT 1`,
      [tableId, businessId, ...locFilter.params]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: `Table #${tableId} not found for this business.`,
      });
    }

    const table = rows[0];
    const requestedOrderId = req.body?.order_id != null ? parseInt(req.body.order_id, 10) : null;

    const tokenRecord = await createDynamicQrToken({
      businessId,
      tableId: table.id,
      locationId: table.location_id || null,
      orderId: Number.isFinite(requestedOrderId) ? requestedOrderId : null,
    });

    let baseUrl = await getBaseSmartOrderingUrl(businessId, table.location_id || null);
    const bodyBaseUrl = typeof req.body?.base_url === 'string' ? req.body.base_url.trim().replace(/\/+$/, '') : '';
    if ((!baseUrl || baseUrl === DEFAULT_SMART_ORDERING_BASE_URL) && /^https?:\/\//i.test(bodyBaseUrl)) {
      baseUrl = normalizeSmartOrderingBaseUrl(bodyBaseUrl);
    }

    const qrTargetUrl = buildDynamicTableQrUrl(baseUrl, table.id, businessId, tokenRecord.token, table.location_id || null);

    const qrDataUrl = await QRCode.toDataURL(qrTargetUrl, {
      width: 400,
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    const qrSvg = await QRCode.toString(qrTargetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    return res.status(201).json({
      success: true,
      is_dynamic: true,
      token: tokenRecord.token,
      table_id: table.id,
      table_name: table.table_name,
      floor_name: table.floor_name,
      business_id: businessId,
      order_id: tokenRecord.order_id,
      qr_url: qrTargetUrl,
      qr_data_url: qrDataUrl,
      qr_svg: qrSvg,
    });
  } catch (error) {
    console.error('createDynamicTableQR error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate dynamic table QR code.',
    });
  }
}

// PUT /api/tables/:id - Edit Table details
async function updateTable(req, res) {
  try {
    let businessId = resolveTableBusinessId(req);
    const { id } = req.params;
    const { floor_id, table_name, shape, width, height, position_x, position_y, pax } = req.body;

    if (!businessId) {
      const [tbRow] = await db.execute('SELECT business_id FROM tables WHERE id = ? LIMIT 1', [id]);
      if (tbRow[0]?.business_id) businessId = String(tbRow[0].business_id).trim();
    }

    if (!table_name || String(table_name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Table name/number is required.',
      });
    }

    const name = String(table_name).trim();

    const locFilter = buildLocationFilterSql('location_id', req);
    const [existing] = await db.execute(
      `SELECT id, location_id FROM tables WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Table not found for this business.',
      });
    }
    let nextTableLocationId = existing[0].location_id != null ? Number(existing[0].location_id) : null;

    const updateFields = ['table_name = ?'];
    const updateParams = [name];

    if (pax !== undefined && pax !== null && String(pax).trim() !== '') {
      const parsedPax = parseInt(pax, 10);
      if (isNaN(parsedPax) || parsedPax < 0) {
        return res.status(400).json({
          success: false,
          message: 'Pax count must be a non-negative number.',
        });
      }
      updateFields.push('pax = ?');
      updateParams.push(parsedPax);
    }

    if (floor_id) {
      const fid = parseInt(floor_id, 10);
      if (isNaN(fid)) {
        return res.status(400).json({
          success: false,
          message: 'Valid floor_id is required.',
        });
      }
      const [floor] = await db.execute(
        'SELECT id, location_id FROM floors WHERE id = ? AND business_id = ?',
        [fid, businessId]
      );
      if (floor.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Floor not found for this business.',
        });
      }
      const floorLocId = floor[0].location_id != null ? Number(floor[0].location_id) : null;
      if (floorLocId && nextTableLocationId && floorLocId !== nextTableLocationId) {
        return res.status(400).json({
          success: false,
          message: 'Selected floor belongs to a different business location.',
        });
      }
      if (!nextTableLocationId && floorLocId) nextTableLocationId = floorLocId;
      updateFields.push('floor_id = ?');
      updateParams.push(fid);
    }

    const allowedShapes = ['Square', 'Rectangle', 'Circle'];
    if (shape && allowedShapes.includes(shape)) {
      updateFields.push('shape = ?');
      updateParams.push(shape);
    }

    if (width !== undefined && !isNaN(parseFloat(width)) && parseFloat(width) > 0) {
      updateFields.push('width = ?');
      updateParams.push(parseFloat(width));
    }

    if (height !== undefined && !isNaN(parseFloat(height)) && parseFloat(height) > 0) {
      updateFields.push('height = ?');
      updateParams.push(parseFloat(height));
    }

    if (position_x !== undefined && !isNaN(parseFloat(position_x))) {
      updateFields.push('position_x = ?');
      updateParams.push(parseFloat(position_x));
    }

    if (position_y !== undefined && !isNaN(parseFloat(position_y))) {
      updateFields.push('position_y = ?');
      updateParams.push(parseFloat(position_y));
    }

    updateParams.push(id, businessId);
    await db.execute(`UPDATE tables SET ${updateFields.join(', ')} WHERE id = ? AND business_id = ?`, updateParams);

    const [updated] = await db.execute(
      `SELECT t.*, f.name AS floor_name 
       FROM tables t 
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ?`,
      [id, businessId]
    );

    const baseUrl = await getBaseSmartOrderingUrl(businessId, updated[0]?.location_id || null);
    const qrTargetUrl = buildTableQrUrl(baseUrl, id, businessId, updated[0]?.location_id || null);

    return res.status(200).json({
      success: true,
      message: 'Table updated successfully.',
      table: {
        ...updated[0],
        business_id: businessId,
        pax: parseInt(updated[0].pax || 0, 10),
        qr_url: qrTargetUrl,
      },
    });
  } catch (error) {
    console.error('updateTable error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// PUT /api/tables/:id/status - Toggle/Set Table Status ('Available' | 'Reserved' | 'Completed')
async function updateTableStatus(req, res) {
  try {
    const businessId = resolveTableBusinessId(req);
    const { id } = req.params;
    const { status } = req.body;

    if (!status || !['Available', 'Reserved', 'Completed'].includes(status)) {
      return res.status(400).json({
        success: false,
        message: 'Valid status (Available, Reserved, or Completed) is required.',
      });
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [existing] = await db.execute(
      `SELECT id FROM tables WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Table not found for this business.',
      });
    }

    await db.execute(
      'UPDATE tables SET status = ? WHERE id = ? AND business_id = ?',
      [status, id, businessId]
    );

    const [updated] = await db.execute(
      `SELECT t.*, f.name AS floor_name, COALESCE(t.location_id, f.location_id) AS resolved_location_id
       FROM tables t 
       JOIN floors f ON t.floor_id = f.id AND f.business_id = t.business_id
       WHERE t.id = ? AND t.business_id = ?`,
      [id, businessId]
    );

    try {
      const resolvedLocId = updated[0]?.location_id || updated[0]?.resolved_location_id || req.locationId || null;
      const tablePayload = {
        ...(updated[0] || { id: Number(id) }),
        business_id: (updated[0] && updated[0].business_id) || businessId,
        ...(resolvedLocId ? { location_id: resolvedLocId } : {}),
      };
      if (resolvedLocId) {
        socket.emitToBusiness(businessId, 'table.updated', tablePayload);
      } else {
        console.warn(`[Tables] Skipping business table.updated emit for table ${id}: missing location_id.`);
      }
      socket.emitToTable(id, 'table.updated', tablePayload, businessId);
    } catch (_) { }

    return res.status(200).json({
      success: true,
      message: `Table status updated to ${status}.`,
      table: updated[0],
    });
  } catch (error) {
    console.error('updateTableStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// DELETE /api/tables/:id - Delete Table
async function deleteTable(req, res) {
  try {
    let businessId = resolveTableBusinessId(req);
    const { id } = req.params;
    if (!businessId) {
      const [tbRow] = await db.execute('SELECT business_id FROM tables WHERE id = ? LIMIT 1', [id]);
      if (tbRow[0]?.business_id) businessId = String(tbRow[0].business_id).trim();
    }

    const locFilter = buildLocationFilterSql('location_id', req);
    const [existing] = await db.execute(
      `SELECT id FROM tables WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Table not found for this business.',
      });
    }

    await db.execute('DELETE FROM dynamic_qr_tokens WHERE table_id = ? AND business_id = ?', [id, businessId]);
    await db.execute('DELETE FROM tables WHERE id = ? AND business_id = ?', [id, businessId]);

    return res.status(200).json({
      success: true,
      message: 'Table deleted successfully.',
    });
  } catch (error) {
    console.error('deleteTable error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

module.exports = {
  addTable,
  getTables,
  getTableById,
  getTableQR,
  createDynamicTableQR,
  updateTable,
  updateTableStatus,
  deleteTable,
};
