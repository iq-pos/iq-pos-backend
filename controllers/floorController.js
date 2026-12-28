const db = require('../config/db');
const {
  buildLocationFilterSql,
  resolveWriteLocationIds,
  validateLocationIdsForBusiness,
} = require('../utils/locationValidator');

// POST /api/floors - Add Floor
async function addFloor(req, res) {
  try {
    const businessId = req.businessId || req.query.business_id || req.body?.business_id || req.headers['x-business-id'];
    const { name } = req.body;
    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Floor name is required.',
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

    const trimmedName = String(name).trim();

    // Check duplicate within this business location
    const [existing] = await db.execute(
      'SELECT id FROM floors WHERE LOWER(name) = LOWER(?) AND business_id = ? AND location_id = ?',
      [trimmedName, businessId, targetLocationId]
    );

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Floor name already exists for this location.',
      });
    }

    const [result] = await db.execute(
      'INSERT INTO floors (name, business_id, location_id) VALUES (?, ?, ?)',
      [trimmedName, businessId, targetLocationId]
    );

    const [newFloor] = await db.execute(
      'SELECT * FROM floors WHERE id = ? AND business_id = ?',
      [result.insertId, businessId]
    );

    return res.status(201).json({
      success: true,
      message: 'Floor created successfully.',
      floor: newFloor[0],
    });
  } catch (error) {
    console.error('addFloor error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// GET /api/floors - List Floors with Table Count
async function getFloors(req, res) {
  try {
    const businessId = req.businessId || req.query.business_id || req.headers['x-business-id'];
    const locFilter = buildLocationFilterSql('f.location_id', req);
    const [floors] = await db.execute(
      `SELECT f.*, COUNT(t.id) AS table_count 
       FROM floors f 
       LEFT JOIN tables t ON f.id = t.floor_id AND t.business_id = f.business_id AND t.location_id = f.location_id
       WHERE f.business_id = ? AND ${locFilter.clause}
       GROUP BY f.id 
       ORDER BY f.id ASC`,
      [businessId, ...locFilter.params]
    );

    return res.status(200).json({
      success: true,
      business_id: businessId,
      floors,
    });
  } catch (error) {
    console.error('getFloors error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// PUT /api/floors/:id - Edit Floor
async function updateFloor(req, res) {
  try {
    const businessId = req.businessId || req.query.business_id || req.body?.business_id || req.headers['x-business-id'];
    const { id } = req.params;
    const { name } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Floor name is required.',
      });
    }

    const trimmedName = String(name).trim();
    const locFilter = buildLocationFilterSql('location_id', req);

    const [existing] = await db.execute(
      `SELECT id, location_id FROM floors WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Floor not found.',
      });
    }
    const floorLocId = existing[0].location_id;

    let targetLocationId = floorLocId;
    if (req.body?.location_id !== undefined && req.body?.location_id !== null && String(req.body.location_id).trim() !== '') {
      const locCheck = await validateLocationIdsForBusiness(businessId, req.body.location_id, {
        requireActive: true,
        user: req.user,
      });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      targetLocationId = locCheck.locationIds[0];
    }

    const [duplicate] = await db.execute(
      'SELECT id FROM floors WHERE LOWER(name) = LOWER(?) AND id != ? AND business_id = ? AND location_id = ?',
      [trimmedName, id, businessId, targetLocationId]
    );

    if (duplicate.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Floor name already exists for this location.',
      });
    }

    await db.execute(
      'UPDATE floors SET name = ?, location_id = ? WHERE id = ? AND business_id = ?',
      [trimmedName, targetLocationId, id, businessId]
    );
    if (floorLocId && Number(floorLocId) !== Number(targetLocationId)) {
      await db.execute(
        'UPDATE tables SET location_id = ? WHERE floor_id = ? AND business_id = ?',
        [targetLocationId, id, businessId]
      );
    }

    const [updated] = await db.execute(
      'SELECT * FROM floors WHERE id = ? AND business_id = ?',
      [id, businessId]
    );

    return res.status(200).json({
      success: true,
      message: 'Floor updated successfully.',
      floor: updated[0],
    });
  } catch (error) {
    console.error('updateFloor error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// DELETE /api/floors/:id - Delete Floor
async function deleteFloor(req, res) {
  try {
    const businessId = req.businessId || req.query.business_id || req.headers['x-business-id'];
    const { id } = req.params;
    const locFilter = buildLocationFilterSql('location_id', req);

    const [existing] = await db.execute(
      `SELECT id FROM floors WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [id, businessId, ...locFilter.params]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Floor not found.',
      });
    }

    await db.execute('DELETE FROM floors WHERE id = ? AND business_id = ?', [id, businessId]);

    return res.status(200).json({
      success: true,
      message: 'Floor deleted successfully.',
    });
  } catch (error) {
    console.error('deleteFloor error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// PUT /api/floors/:id/floor-plan - Save visual floor plan layout (table positions, shapes, sizes)
async function saveFloorPlanLayout(req, res) {
  let connection;
  try {
    const businessId = req.businessId || req.query.business_id || req.body?.business_id || req.headers['x-business-id'];
    const { id } = req.params;
    const floorId = parseInt(id, 10);
    if (isNaN(floorId)) {
      return res.status(400).json({ success: false, message: 'Invalid floor ID.' });
    }

    const { tables, canvas_width, canvas_height } = req.body;

    if (!Array.isArray(tables)) {
      return res.status(400).json({ success: false, message: 'tables must be an array.' });
    }

    const locFilter = buildLocationFilterSql('location_id', req);

    // Check floor exists for this business & authorized location
    const [floorRows] = await db.execute(
      `SELECT id, location_id FROM floors WHERE id = ? AND business_id = ? AND ${locFilter.clause}`,
      [floorId, businessId, ...locFilter.params]
    );
    if (floorRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Floor not found.' });
    }

    connection = await db.getConnection();
    await connection.beginTransaction();

    // Optionally update canvas dimensions if provided
    if (canvas_width && canvas_height) {
      const cw = parseInt(canvas_width, 10);
      const ch = parseInt(canvas_height, 10);
      if (!isNaN(cw) && !isNaN(ch) && cw > 0 && ch > 0) {
        await connection.execute(
          'UPDATE floors SET canvas_width = ?, canvas_height = ? WHERE id = ? AND business_id = ?',
          [cw, ch, floorId, businessId]
        );
      }
    }

    const allowedShapes = ['Square', 'Rectangle', 'Circle'];

    for (const t of tables) {
      const tableId = parseInt(t.id, 10);
      if (isNaN(tableId)) continue;

      const posX = !isNaN(parseFloat(t.position_x)) ? parseFloat(t.position_x) : 0.0;
      const posY = !isNaN(parseFloat(t.position_y)) ? parseFloat(t.position_y) : 0.0;
      const width = !isNaN(parseFloat(t.width)) && parseFloat(t.width) > 0 ? parseFloat(t.width) : 100.0;
      const height = !isNaN(parseFloat(t.height)) && parseFloat(t.height) > 0 ? parseFloat(t.height) : 100.0;
      const shape = allowedShapes.includes(t.shape) ? t.shape : 'Square';

      await connection.execute(
        `UPDATE tables 
         SET shape = ?, position_x = ?, position_y = ?, width = ?, height = ? 
         WHERE id = ? AND floor_id = ? AND business_id = ?`,
        [shape, posX, posY, width, height, tableId, floorId, businessId]
      );
    }

    await connection.commit();
    connection.release();
    connection = null;

    return res.status(200).json({
      success: true,
      message: 'Floor plan layout saved successfully.',
    });
  } catch (error) {
    if (connection) {
      await connection.rollback();
      connection.release();
    }
    console.error('saveFloorPlanLayout error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error while saving floor plan layout.',
    });
  }
}

// GET /api/floors/statuses - Lightweight floor & table status summary for app launch
// When `?include_active_orders=1` is passed, also returns fully hydrated active
// Dine-In orders (`active_orders`) in the same round trip for instant offline SQLite seeding.
async function getFloorTableStatuses(req, res) {
  try {
    const businessId = req.businessId || req.query.business_id || req.headers['x-business-id'];
    const flrLocFilter = buildLocationFilterSql('location_id', req);
    const includeActiveOrders =
      req.query?.include_active_orders === '1' ||
      String(req.query?.include_active_orders || '').toLowerCase() === 'true';

    const [[floors], [tables], [activeOrders]] = await Promise.all([
      db.execute(
        `SELECT id, name, location_id FROM floors WHERE business_id = ? AND ${flrLocFilter.clause} ORDER BY id ASC`,
        [businessId, ...flrLocFilter.params]
      ),
      db.execute(
        `SELECT id, floor_id, location_id, table_name, status, pax FROM tables WHERE business_id = ? AND ${flrLocFilter.clause} ORDER BY id ASC`,
        [businessId, ...flrLocFilter.params]
      ),
      db.execute(
        `SELECT id, table_id, order_number, COALESCE(revision_number, 1) AS revision_number
         FROM transactions
         WHERE business_id = ? AND ${flrLocFilter.clause}
           AND order_type = 'DineIn'
           AND order_status IN ('Pending', 'KitchenIn')
           AND table_id IS NOT NULL
         ORDER BY id DESC`,
        [businessId, ...flrLocFilter.params]
      ),
    ]);

    const activeOrderByTable = new Map();
    const activeOrderIds = [];
    for (const row of activeOrders) {
      const tid = Number(row.table_id);
      if (tid > 0 && !activeOrderByTable.has(tid)) {
        const oid = Number(row.id);
        activeOrderByTable.set(tid, {
          active_order_id: oid,
          active_order_number: row.order_number || null,
          revision_number: parseInt(row.revision_number, 10) || 1,
        });
        activeOrderIds.push(oid);
      }
    }

    const tablesByFloor = new Map();
    for (const t of tables) {
      const tid = Number(t.id);
      const fid = Number(t.floor_id);
      const active = activeOrderByTable.get(tid);
      const hasActiveOrder = Boolean(active);
      const normalizedStatus = hasActiveOrder
        ? 'Reserved'
        : (t.status === 'Completed'
            ? 'Completed'
            : (t.status === 'Reserved' ? 'Reserved' : 'Available'));

      if (!tablesByFloor.has(fid)) {
        tablesByFloor.set(fid, []);
      }
      tablesByFloor.get(fid).push({
        id: tid,
        floor_id: fid,
        location_id: t.location_id != null ? Number(t.location_id) : null,
        table_name: t.table_name,
        status: normalizedStatus,
        pax: parseInt(t.pax || 0, 10),
        has_active_order: hasActiveOrder,
        active_order_id: active ? active.active_order_id : null,
        active_order_number: active ? active.active_order_number : null,
        revision_number: active ? active.revision_number : 0,
      });
    }

    const payloadFloors = floors.map((f) => {
      const floorId = Number(f.id);
      const floorTables = tablesByFloor.get(floorId) || [];
      return {
        id: floorId,
        location_id: f.location_id != null ? Number(f.location_id) : null,
        name: f.name,
        table_count: floorTables.length,
        tables: floorTables,
      };
    });

    const response = {
      success: true,
      business_id: businessId,
      floors: payloadFloors,
    };

    if (includeActiveOrders) {
      let hydratedActiveOrders = [];
      if (activeOrderIds.length > 0) {
        const placeholders = activeOrderIds.map(() => '?').join(', ');
        const [fullRows] = await db.execute(
          `SELECT o.*, c.name AS customer_name, c.phone AS customer_phone,
                  c.credits AS customer_credits, c.points AS customer_points,
                  dp.name AS delivery_partner_name, dp.phone AS delivery_partner_phone
             FROM transactions o
             LEFT JOIN customers c ON o.customer_id = c.id
             LEFT JOIN delivery_partners dp ON o.delivery_partner_id = dp.id
            WHERE o.id IN (${placeholders})
            ORDER BY o.id DESC`,
          activeOrderIds
        );
        if (fullRows.length > 0) {
          const { hydrateOrders } = require('./orderController');
          const locId = req.locationScope === 'all' ? null : (req.locationId || null);
          hydratedActiveOrders = await hydrateOrders(fullRows, db, {
            businessId,
            locationId: locId,
          });
        }
      }
      response.active_orders = hydratedActiveOrders;
    }

    return res.status(200).json(response);
  } catch (error) {
    console.error('getFloorTableStatuses error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

module.exports = {
  addFloor,
  getFloors,
  getFloorTableStatuses,
  updateFloor,
  deleteFloor,
  saveFloorPlanLayout,
};
