const db = require('../config/db');
const {
  resolveWriteLocationIds,
  buildLocationFilterSql,
} = require('../utils/locationValidator');

/**
 * Resolves the business_id for the incoming request.
 * Prioritizes:
 * 1. req.businessId / req.user.business_id (from JWT verification)
 * 2. Header 'x-business-id'
 * 3. req.body.business_id or req.query.business_id
 * 4. Business ID from users table (Admin)
 * 5. Default fallback '100'
 */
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
    } catch (_) { }
  }
  return null;
}

function parseIdArray(raw) {
  if (!raw) return [];
  const dedupe = (arr) => {
    const seen = new Set();
    const out = [];
    for (const item of arr) {
      const val = item && typeof item === 'object' ? item.id : item;
      const n = parseInt(val, 10);
      if (!isNaN(n) && n > 0 && !seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
    return out;
  };
  if (typeof raw === 'number') {
    return dedupe([raw]);
  }
  if (Array.isArray(raw)) {
    return dedupe(raw);
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return dedupe(parsed);
      }
      if (typeof parsed === 'number' || typeof parsed === 'string') {
        return dedupe([parsed]);
      }
    } catch (_) {
      return dedupe(trimmed.split(',').map((x) => x.trim()));
    }
  }
  return [];
}

function resolveRequestedGroupIds(body, fallbackRow = null) {
  if (body && typeof body === 'object') {
    if (body.printer_group_ids !== undefined) {
      return parseIdArray(body.printer_group_ids);
    }
    if (body.printerGroupIds !== undefined) {
      return parseIdArray(body.printerGroupIds);
    }
    if (Array.isArray(body.printer_groups)) {
      return parseIdArray(body.printer_groups);
    }
    if (Array.isArray(body.printerGroups)) {
      return parseIdArray(body.printerGroups);
    }
    const hasSingle = body.printer_group_id !== undefined || body.printerGroupId !== undefined;
    if (hasSingle) {
      const rawSingle = body.printer_group_id !== undefined ? body.printer_group_id : body.printerGroupId;
      return parseIdArray(rawSingle != null ? [rawSingle] : []);
    }
  }
  if (fallbackRow) {
    const existingIds = parseIdArray(fallbackRow.printer_group_ids);
    if (existingIds.length > 0) return existingIds;
    return parseIdArray(fallbackRow.printer_group_id != null ? [fallbackRow.printer_group_id] : []);
  }
  return [];
}

async function loadPrinterGroupMap(businessId) {
  const map = new Map();
  if (!businessId) return map;
  const [rows] = await db.execute(
    `SELECT pg.id, pg.business_id, pg.name, pg.description
     FROM printer_groups pg
     WHERE pg.business_id = ?`,
    [businessId]
  );
  const locIdsByGroup = new Map();
  const overridesByGroup = new Map();
  const firstOverrideByGroup = new Map();
  if (rows.length > 0) {
    const ph = rows.map(() => '?').join(',');
    const [pglRows] = await db.execute(
      `SELECT printer_group_id, location_id, assignment_type, category_ids, product_ids
         FROM printer_group_locations
        WHERE business_id = ? AND printer_group_id IN (${ph})
        ORDER BY location_id ASC`,
      [businessId, ...rows.map((r) => r.id)]
    );
    for (const m of pglRows) {
      const gid = Number(m.printer_group_id);
      const lid = Number(m.location_id);
      if (!locIdsByGroup.has(gid)) locIdsByGroup.set(gid, []);
      locIdsByGroup.get(gid).push(lid);
      if (!overridesByGroup.has(gid)) overridesByGroup.set(gid, new Map());
      overridesByGroup.get(gid).set(lid, m);
      if (!firstOverrideByGroup.has(gid)) firstOverrideByGroup.set(gid, m);
    }
  }
  for (const r of rows) {
    const firstOv = firstOverrideByGroup.get(Number(r.id));
    const type = (firstOv && firstOv.assignment_type) === 'Product' ? 'Product' : 'Category';
    const mappedLocs = locIdsByGroup.get(Number(r.id)) || [];
    map.set(r.id, {
      id: r.id,
      business_id: String(r.business_id || businessId),
      location_ids: mappedLocs,
      overrides_by_location: overridesByGroup.get(Number(r.id)) || new Map(),
      name: r.name,
      assignment_type: type,
      category_ids: type === 'Category' && firstOv ? parseIdArray(firstOv.category_ids) : [],
      product_ids: type === 'Product' && firstOv ? parseIdArray(firstOv.product_ids) : [],
      description: r.description || null,
    });
  }
  return map;
}

async function validatePrinterGroupIds(groupIds, businessId, locationId = null) {
  if (!groupIds || groupIds.length === 0) return null;
  const placeholders = groupIds.map(() => '?').join(',');
  const [pgRows] = await db.execute(
    `SELECT id FROM printer_groups WHERE business_id = ? AND id IN (${placeholders})`,
    [businessId, ...groupIds]
  );
  if (pgRows.length !== groupIds.length) {
    return groupIds.length === 1
      ? 'The selected printer group does not belong to your business.'
      : 'One or more selected printer groups do not belong to your business.';
  }
  if (locationId) {
    const [mappedRows] = await db.execute(
      `SELECT printer_group_id, location_id FROM printer_group_locations
        WHERE business_id = ? AND printer_group_id IN (${placeholders})`,
      [businessId, ...groupIds]
    );
    const locsByGroup = new Map();
    for (const r of mappedRows) {
      const gid = Number(r.printer_group_id);
      if (!locsByGroup.has(gid)) locsByGroup.set(gid, []);
      locsByGroup.get(gid).push(Number(r.location_id));
    }
    const targetLoc = Number(locationId);
    for (const pg of pgRows) {
      const allowedLocs = locsByGroup.get(Number(pg.id)) || [];
      if (allowedLocs.length > 0 && !allowedLocs.includes(targetLoc)) {
        return 'One or more selected printer groups are not assigned to this printer\'s location.';
      }
    }
  }
  return null;
}

function formatPrinter(row, groupMap = null) {
  if (!row) return null;
  let groupIds = parseIdArray(row.printer_group_ids);
  if (groupIds.length === 0 && row.printer_group_id != null) {
    groupIds = parseIdArray([row.printer_group_id]);
  }

  const printerLocId = row.location_id != null ? Number(row.location_id) : null;
  let resolvedGroups = [];
  if (groupMap instanceof Map) {
    resolvedGroups = groupIds
      .map((gid) => {
        const g = groupMap.get(gid);
        if (!g) return null;
        const ov = printerLocId && g.overrides_by_location instanceof Map
          ? g.overrides_by_location.get(printerLocId)
          : null;
        const effType = (ov && ov.assignment_type ? ov.assignment_type : g.assignment_type) === 'Product'
          ? 'Product'
          : 'Category';
        const effCategoryIds = effType === 'Category'
          ? (ov && ov.category_ids !== null && ov.category_ids !== undefined ? parseIdArray(ov.category_ids) : g.category_ids)
          : [];
        const effProductIds = effType === 'Product'
          ? (ov && ov.product_ids !== null && ov.product_ids !== undefined ? parseIdArray(ov.product_ids) : g.product_ids)
          : [];
        return {
          id: g.id,
          business_id: g.business_id,
          location_ids: g.location_ids,
          name: g.name,
          assignment_type: effType,
          category_ids: effCategoryIds,
          product_ids: effProductIds,
          description: g.description,
        };
      })
      .filter(Boolean);
    groupIds = resolvedGroups.map((g) => g.id);
  }
  const primaryGroup = resolvedGroups[0] || null;

  return {
    id: row.id,
    business_id: String(row.business_id || ''),
    location_id: row.location_id != null ? Number(row.location_id) : null,
    location_name: row.location_name || null,
    location_code: row.location_code || null,
    printer_name: row.printer_name,
    connection_type: row.connection_type || 'lan',
    ip_address: row.ip_address,
    port: parseInt(row.port, 10) || 9100,
    paper_size: row.paper_size || 'mm80',
    is_enabled: Boolean(row.is_enabled),
    is_default: Boolean(row.is_default),
    order_receipt_enabled: Boolean(row.order_receipt_enabled),
    kitchen_receipt_enabled: Boolean(row.kitchen_receipt_enabled),
    print_reports: Boolean(row.print_reports),
    store_logo_path: row.store_logo_path || null,
    addr_line1: row.addr_line1 || null,
    addr_line2: row.addr_line2 || null,
    addr_line3: row.addr_line3 || null,
    addr_line4: row.addr_line4 || null,
    phone_number: row.phone_number || null,
    business_name: row.business_name || '',
    printer_group_id: primaryGroup
      ? primaryGroup.id
      : (row.printer_group_id != null ? parseInt(row.printer_group_id, 10) : (groupIds[0] || null)),
    printer_group_name: primaryGroup ? primaryGroup.name : (row.printer_group_name || null),
    assignment_type: primaryGroup ? primaryGroup.assignment_type : (row.assignment_type || null),
    category_ids: primaryGroup ? primaryGroup.category_ids : parseIdArray(row.category_ids),
    product_ids: primaryGroup ? primaryGroup.product_ids : parseIdArray(row.product_ids),
    printer_group_ids: groupIds,
    printer_groups: resolvedGroups,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function authorizePrinterLocation(row, req) {
  if (!req || !req.locationScope) return true;
  const rowLocId = Number(row.location_id);
  if (req.locationScope === 'all') {
    const allowed = Array.isArray(req.allowedLocationIds) ? req.allowedLocationIds : [];
    return allowed.includes(rowLocId);
  }
  return rowLocId === Number(req.locationId);
}

// GET /api/printers
async function getPrinters(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to fetch printers.',
      });
    }

    const locFilter = req.locationScope
      ? buildLocationFilterSql('p.location_id', req)
      : { clause: '1 = 1', params: [] };

    let query = `SELECT p.*,
                        l.name AS location_name,
                        l.location_code AS location_code,
                        pg.name AS printer_group_name
                 FROM printers p
                 LEFT JOIN locations l ON l.id = p.location_id
                 LEFT JOIN printer_groups pg ON p.printer_group_id = pg.id
                 WHERE p.business_id = ? AND ${locFilter.clause}`;
    const params = [businessId, ...locFilter.params];

    if (req.query && req.query.connection_type && String(req.query.connection_type).trim()) {
      query += ` AND p.connection_type = ?`;
      params.push(String(req.query.connection_type).trim().toLowerCase());
    }

    query += ` ORDER BY p.is_default DESC, p.printer_name ASC`;

    const [[rows], groupMap] = await Promise.all([
      db.execute(query, params),
      loadPrinterGroupMap(businessId),
    ]);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      printers: rows.map((row) => formatPrinter(row, groupMap)),
      count: rows.length,
    });
  } catch (error) {
    console.error('getPrinters error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve printers.',
    });
  }
}

// GET /api/printers/:id
async function getPrinterById(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to fetch printer details.',
      });
    }
    const { id } = req.params;
    const [[rows], groupMap] = await Promise.all([
      db.execute(
        `SELECT p.*,
                l.name AS location_name,
                l.location_code AS location_code,
                pg.name AS printer_group_name
         FROM printers p
         LEFT JOIN locations l ON l.id = p.location_id
         LEFT JOIN printer_groups pg ON p.printer_group_id = pg.id
         WHERE p.id = ? AND p.business_id = ?`,
        [id, businessId]
      ),
      loadPrinterGroupMap(businessId),
    ]);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Printer not found or belongs to another business.',
      });
    }

    if (!authorizePrinterLocation(rows[0], req)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Printer does not belong to the selected location.',
      });
    }

    return res.status(200).json({
      success: true,
      business_id: businessId,
      printer: formatPrinter(rows[0], groupMap),
    });
  } catch (error) {
    console.error('getPrinterById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve printer.',
    });
  }
}

// POST /api/printers
async function addPrinter(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to add a printer.',
      });
    }

    const {
      printer_name,
      connection_type = 'lan',
      ip_address,
      port = 9100,
      paper_size = 'mm80',
      is_enabled = 1,
      is_default = 0,
      order_receipt_enabled = 1,
      kitchen_receipt_enabled = 1,
      print_reports = 0,
      store_logo_path = null,
      addr_line1 = null,
      addr_line2 = null,
      addr_line3 = null,
      addr_line4 = null,
      phone_number = null,
      business_name = '',
    } = req.body;

    if (!printer_name || String(printer_name).trim() === '') {
      return res.status(400).json({ success: false, message: 'Printer name is required.' });
    }

    const connType = String(connection_type || 'lan').trim().toLowerCase();
    let cleanIp = String(ip_address || '').trim();
    if (connType === 'lan' || connType === 'wifi') {
      if (!cleanIp) {
        return res.status(400).json({ success: false, message: 'IP address is required for LAN/Wi-Fi printers.' });
      }
    } else {
      if (!cleanIp) {
        cleanIp = connType.toUpperCase();
      }
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    const cleanPort = parseInt(port, 10) || 9100;
    const isDef = is_default ? 1 : 0;
    const cleanGroupIds = resolveRequestedGroupIds(req.body);
    const cleanPrimaryGroupId = cleanGroupIds[0] || null;
    const cleanGroupIdsJson = cleanGroupIds.length > 0 ? JSON.stringify(cleanGroupIds) : null;

    const groupErr = await validatePrinterGroupIds(cleanGroupIds, businessId, targetLocationId);
    if (groupErr) {
      return res.status(400).json({ success: false, message: groupErr });
    }

    if (isDef === 1) {
      await db.execute(
        'UPDATE printers SET is_default = 0 WHERE business_id = ? AND location_id = ?',
        [businessId, targetLocationId]
      );
    }

    const [result] = await db.execute(
      `INSERT INTO printers (
        business_id, location_id, printer_name, connection_type, ip_address, port, paper_size,
        is_enabled, is_default, order_receipt_enabled, kitchen_receipt_enabled, print_reports,
        store_logo_path, addr_line1, addr_line2, addr_line3, addr_line4, phone_number, business_name,
        printer_group_id, printer_group_ids
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        printer_name = VALUES(printer_name),
        connection_type = VALUES(connection_type),
        paper_size = VALUES(paper_size),
        is_enabled = VALUES(is_enabled),
        is_default = VALUES(is_default),
        order_receipt_enabled = VALUES(order_receipt_enabled),
        kitchen_receipt_enabled = VALUES(kitchen_receipt_enabled),
        print_reports = VALUES(print_reports),
        store_logo_path = VALUES(store_logo_path),
        addr_line1 = VALUES(addr_line1),
        addr_line2 = VALUES(addr_line2),
        addr_line3 = VALUES(addr_line3),
        addr_line4 = VALUES(addr_line4),
        phone_number = VALUES(phone_number),
        business_name = VALUES(business_name),
        printer_group_id = VALUES(printer_group_id),
        printer_group_ids = VALUES(printer_group_ids),
        updated_at = NOW()`,
      [
        businessId,
        targetLocationId,
        String(printer_name).trim(),
        connType,
        cleanIp,
        cleanPort,
        paper_size || 'mm80',
        is_enabled ? 1 : 0,
        isDef,
        order_receipt_enabled ? 1 : 0,
        kitchen_receipt_enabled ? 1 : 0,
        print_reports ? 1 : 0,
        store_logo_path || null,
        addr_line1 || null,
        addr_line2 || null,
        addr_line3 || null,
        addr_line4 || null,
        phone_number || null,
        business_name || '',
        cleanPrimaryGroupId,
        cleanGroupIdsJson,
      ]
    );

    const insertedId = result.insertId || (
      (await db.execute(
        'SELECT id FROM printers WHERE business_id = ? AND location_id = ? AND ip_address = ? AND port = ? LIMIT 1',
        [businessId, targetLocationId, cleanIp, cleanPort]
      ))[0][0]?.id
    );

    const [[savedRows], groupMap] = await Promise.all([
      db.execute(
        `SELECT p.*,
                l.name AS location_name,
                l.location_code AS location_code,
                pg.name AS printer_group_name
         FROM printers p
         LEFT JOIN locations l ON l.id = p.location_id
         LEFT JOIN printer_groups pg ON p.printer_group_id = pg.id
         WHERE p.id = ? AND p.business_id = ?`,
        [insertedId, businessId]
      ),
      loadPrinterGroupMap(businessId),
    ]);
    const saved = savedRows.length > 0 ? formatPrinter(savedRows[0], groupMap) : null;

    return res.status(201).json({
      success: true,
      message: 'Printer saved successfully.',
      printer: saved,
    });
  } catch (error) {
    console.error('addPrinter error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save printer.',
    });
  }
}

// PUT /api/printers/:id
async function updatePrinter(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to update a printer.',
      });
    }
    const { id } = req.params;
    const {
      printer_name,
      connection_type = 'lan',
      ip_address,
      port = 9100,
      paper_size = 'mm80',
      is_enabled = 1,
      is_default = 0,
      order_receipt_enabled = 1,
      kitchen_receipt_enabled = 1,
      print_reports = 0,
      store_logo_path,
      addr_line1,
      addr_line2,
      addr_line3,
      addr_line4,
      phone_number,
      business_name,
    } = req.body;

    const [existing] = await db.execute(
      'SELECT * FROM printers WHERE id = ? AND business_id = ?',
      [id, businessId]
    );

    if (existing.length === 0) {
      return res.status(404).json({ success: false, message: 'Printer not found or belongs to another business.' });
    }
    if (!authorizePrinterLocation(existing[0], req)) {
      return res.status(403).json({ success: false, message: 'Forbidden: Printer does not belong to the selected location.' });
    }

    let targetLocationId = Number(existing[0].location_id);
    if (req.body.location_id !== undefined || req.body.locationId !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      targetLocationId = locCheck.locationIds[0];
    }

    if (!printer_name || String(printer_name).trim() === '') {
      return res.status(400).json({ success: false, message: 'Printer name is required.' });
    }

    const connType = String(connection_type || existing[0].connection_type || 'lan').trim().toLowerCase();
    let cleanIp = String(ip_address !== undefined ? ip_address : existing[0].ip_address || '').trim();
    if (connType === 'lan' || connType === 'wifi') {
      if (!cleanIp) {
        return res.status(400).json({ success: false, message: 'IP address is required for LAN/Wi-Fi printers.' });
      }
    } else {
      if (!cleanIp) {
        cleanIp = connType.toUpperCase();
      }
    }

    const cleanPort = parseInt(port, 10) || 9100;
    const isDef = is_default ? 1 : 0;

    // Check IP/port collision within same business + location if IP, port, or location changed
    if (
      cleanIp &&
      (cleanIp !== existing[0].ip_address ||
        cleanPort !== existing[0].port ||
        targetLocationId !== Number(existing[0].location_id))
    ) {
      const [clash] = await db.execute(
        'SELECT id FROM printers WHERE business_id = ? AND location_id = ? AND ip_address = ? AND port = ? AND id != ?',
        [businessId, targetLocationId, cleanIp, cleanPort, id]
      );
      if (clash.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Another printer is already configured with IP "${cleanIp}" on port ${cleanPort} in this location.`,
        });
      }
    }

    if (isDef === 1) {
      await db.execute(
        'UPDATE printers SET is_default = 0 WHERE business_id = ? AND location_id = ? AND id != ?',
        [businessId, targetLocationId, id]
      );
    }

    const cleanGroupIds = resolveRequestedGroupIds(req.body, existing[0]);
    const cleanPrimaryGroupId = cleanGroupIds[0] || null;
    const cleanGroupIdsJson = cleanGroupIds.length > 0 ? JSON.stringify(cleanGroupIds) : null;

    const groupErr = await validatePrinterGroupIds(cleanGroupIds, businessId, targetLocationId);
    if (groupErr) {
      return res.status(400).json({ success: false, message: groupErr });
    }

    await db.execute(
      `UPDATE printers SET
        location_id = ?,
        printer_name = ?,
        connection_type = ?,
        ip_address = ?,
        port = ?,
        paper_size = ?,
        is_enabled = ?,
        is_default = ?,
        order_receipt_enabled = ?,
        kitchen_receipt_enabled = ?,
        print_reports = ?,
        store_logo_path = ?,
        addr_line1 = ?,
        addr_line2 = ?,
        addr_line3 = ?,
        addr_line4 = ?,
        phone_number = ?,
        business_name = ?,
        printer_group_id = ?,
        printer_group_ids = ?,
        updated_at = NOW()
      WHERE id = ? AND business_id = ?`,
      [
        targetLocationId,
        String(printer_name || '').trim(),
        connType,
        cleanIp,
        cleanPort,
        paper_size || 'mm80',
        is_enabled ? 1 : 0,
        isDef,
        order_receipt_enabled ? 1 : 0,
        kitchen_receipt_enabled ? 1 : 0,
        print_reports ? 1 : 0,
        store_logo_path !== undefined ? (store_logo_path || null) : existing[0].store_logo_path,
        addr_line1 !== undefined ? (addr_line1 || null) : existing[0].addr_line1,
        addr_line2 !== undefined ? (addr_line2 || null) : existing[0].addr_line2,
        addr_line3 !== undefined ? (addr_line3 || null) : existing[0].addr_line3,
        addr_line4 !== undefined ? (addr_line4 || null) : existing[0].addr_line4,
        phone_number !== undefined ? (phone_number || null) : existing[0].phone_number,
        business_name !== undefined ? (business_name || '') : existing[0].business_name,
        cleanPrimaryGroupId,
        cleanGroupIdsJson,
        id,
        businessId,
      ]
    );

    const [[updatedRows], groupMap] = await Promise.all([
      db.execute(
        `SELECT p.*,
                l.name AS location_name,
                l.location_code AS location_code,
                pg.name AS printer_group_name
         FROM printers p
         LEFT JOIN locations l ON l.id = p.location_id
         LEFT JOIN printer_groups pg ON p.printer_group_id = pg.id
         WHERE p.id = ? AND p.business_id = ?`,
        [id, businessId]
      ),
      loadPrinterGroupMap(businessId),
    ]);

    return res.status(200).json({
      success: true,
      message: 'Printer updated successfully.',
      printer: formatPrinter(updatedRows[0], groupMap),
    });
  } catch (error) {
    console.error('updatePrinter error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update printer.',
    });
  }
}

// DELETE /api/printers/:id
async function deletePrinter(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to delete a printer.',
      });
    }
    const { id } = req.params;

    const [existing] = await db.execute(
      'SELECT id, location_id FROM printers WHERE id = ? AND business_id = ?',
      [id, businessId]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Printer not found or belongs to another business.',
      });
    }
    if (!authorizePrinterLocation(existing[0], req)) {
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Printer does not belong to the selected location.',
      });
    }

    const [result] = await db.execute(
      'DELETE FROM printers WHERE id = ? AND business_id = ?',
      [id, businessId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        success: false,
        message: 'Printer not found or belongs to another business.',
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Printer deleted successfully.',
    });
  } catch (error) {
    console.error('deletePrinter error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete printer.',
    });
  }
}

// POST /api/printers/sync
// Batch synchronize printers for the given business
async function syncPrinters(req, res) {
  try {
    const businessId = resolveBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to synchronize printers.',
      });
    }
    const locCheck = await resolveWriteLocationIds(req, { multi: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    const { printers = [] } = req.body;
    const groupMap = await loadPrinterGroupMap(businessId);

    if (Array.isArray(printers)) {
      for (const p of printers) {
        if (!p) continue;
        const name = p.printer_name || p.printerName;
        const connType = String(p.connection_type || p.connectionType || 'lan').toLowerCase();
        const ip = p.ip_address || p.ipAddress || (connType !== 'lan' ? connType.toUpperCase() : '');
        const port = parseInt(p.port, 10) || 9100;
        const paperSize = p.paper_size || p.paperSize || 'mm80';
        const isEnabled = (p.is_enabled ?? p.isEnabled) ? 1 : 0;
        const isDefault = (p.is_default ?? p.isDefault) ? 1 : 0;
        const orderReceipt = (p.order_receipt_enabled ?? p.orderReceiptEnabled) ? 1 : 0;
        const kitchenReceipt = (p.kitchen_receipt_enabled ?? p.kitchenReceiptEnabled) ? 1 : 0;
        const printReports = (p.print_reports ?? p.printReports) ? 1 : 0;
        const storeLogo = p.store_logo_path || p.storeLogoPath || null;
        const a1 = p.addr_line1 || p.addrLine1 || null;
        const a2 = p.addr_line2 || p.addrLine2 || null;
        const a3 = p.addr_line3 || p.addrLine3 || null;
        const a4 = p.addr_line4 || p.addrLine4 || null;
        const phone = p.phone_number || p.phoneNumber || null;
        const bizName = p.business_name || p.businessName || '';
        const cleanGroupIds = resolveRequestedGroupIds(p).filter((gid) => {
          const g = groupMap.get(gid);
          if (!g) return false;
          return !g.location_ids?.length || g.location_ids.includes(targetLocationId);
        });
        const cleanPrimaryGroupId = cleanGroupIds[0] || null;
        const cleanGroupIdsJson = cleanGroupIds.length > 0 ? JSON.stringify(cleanGroupIds) : null;

        if (!name || !ip) continue;

        if (isDefault === 1) {
          await db.execute(
            'UPDATE printers SET is_default = 0 WHERE business_id = ? AND location_id = ?',
            [businessId, targetLocationId]
          );
        }

        await db.execute(
          `INSERT INTO printers (
            business_id, location_id, printer_name, connection_type, ip_address, port, paper_size,
            is_enabled, is_default, order_receipt_enabled, kitchen_receipt_enabled, print_reports,
            store_logo_path, addr_line1, addr_line2, addr_line3, addr_line4, phone_number, business_name,
            printer_group_id, printer_group_ids
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON DUPLICATE KEY UPDATE
            printer_name = VALUES(printer_name),
            connection_type = VALUES(connection_type),
            paper_size = VALUES(paper_size),
            is_enabled = VALUES(is_enabled),
            is_default = VALUES(is_default),
            order_receipt_enabled = VALUES(order_receipt_enabled),
            kitchen_receipt_enabled = VALUES(kitchen_receipt_enabled),
            print_reports = VALUES(print_reports),
            store_logo_path = VALUES(store_logo_path),
            addr_line1 = VALUES(addr_line1),
            addr_line2 = VALUES(addr_line2),
            addr_line3 = VALUES(addr_line3),
            addr_line4 = VALUES(addr_line4),
            phone_number = VALUES(phone_number),
            business_name = VALUES(business_name),
            printer_group_id = VALUES(printer_group_id),
            printer_group_ids = VALUES(printer_group_ids),
            updated_at = NOW()`,
          [
            businessId,
            targetLocationId,
            String(name).trim(),
            connType,
            String(ip).trim(),
            port,
            paperSize,
            isEnabled,
            isDefault,
            orderReceipt,
            kitchenReceipt,
            printReports,
            storeLogo,
            a1,
            a2,
            a3,
            a4,
            phone,
            bizName,
            cleanPrimaryGroupId,
            cleanGroupIdsJson,
          ]
        );
      }
    }

    const [rows] = await db.execute(
      `SELECT p.*,
              l.name AS location_name,
              l.location_code AS location_code,
              pg.name AS printer_group_name
       FROM printers p
       LEFT JOIN locations l ON l.id = p.location_id
       LEFT JOIN printer_groups pg ON p.printer_group_id = pg.id
       WHERE p.business_id = ? AND p.location_id = ?
       ORDER BY p.is_default DESC, p.printer_name ASC`,
      [businessId, targetLocationId]
    );

    return res.status(200).json({
      success: true,
      message: 'Printers synchronized successfully.',
      business_id: businessId,
      printers: rows.map((row) => formatPrinter(row, groupMap)),
      count: rows.length,
    });
  } catch (error) {
    console.error('syncPrinters error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to synchronize printers.',
    });
  }
}

module.exports = {
  getPrinters,
  getPrinterById,
  addPrinter,
  updatePrinter,
  deletePrinter,
  syncPrinters,
  resolveBusinessId,
  formatPrinter,
};
