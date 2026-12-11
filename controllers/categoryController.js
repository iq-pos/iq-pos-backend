const db = require('../config/db');
const {
  resolveWriteLocationIds,
  buildJunctionLocationFilterSql,
  buildDefaultOverrideJoinSql,
  attachLocationMetadata,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
} = require('../utils/locationValidator');

const CATEGORY_OVERRIDE_COLS = ['status', 'display_order'];

async function formatCategoriesWithLocations(rows) {
  return attachLocationMetadata(rows, {
    junctionTable: 'category_locations',
    fkColumn: 'category_id',
    overrideCols: CATEGORY_OVERRIDE_COLS,
  });
}

function parseDisplayOrder(raw, fallback = 0) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

// ─────────────────────────────────────────
// POST /api/categories - Add Category
// ─────────────────────────────────────────
async function addCategory(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const { name, description, status, display_order } = req.body;

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Category name is required.',
      });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: true });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const assignedLocationIds = locCheck.locationIds;

    const trimmedName = String(name).trim();
    const categoryStatus = status === 'Inactive' ? 'Inactive' : 'Active';
    const displayOrder = parseDisplayOrder(display_order, 0);

    // Check duplicate name within this business
    const [existing] = await db.execute(
      'SELECT id FROM categories WHERE LOWER(name) = LOWER(?) AND business_id = ?',
      [trimmedName, businessId]
    );

    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Category name already exists for this business.',
      });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    const [result] = await conn.execute(
      'INSERT INTO categories (name, description, business_id) VALUES (?, ?, ?)',
      [trimmedName, description ? String(description).trim() : null, businessId]
    );

    await upsertEntityLocationOverrides(
      conn,
      'category_locations',
      'category_id',
      businessId,
      result.insertId,
      assignedLocationIds.map((lid) => ({
        location_id: lid,
        values: { status: categoryStatus, display_order: displayOrder },
      })),
      CATEGORY_OVERRIDE_COLS
    );
    await conn.commit();

    const [newCat] = await db.execute(
      `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
              COALESCE(loc_ov.display_order, 0) AS display_order,
              c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
         FROM categories c
         LEFT JOIN category_locations loc_ov ON loc_ov.category_id = c.id AND loc_ov.location_id = ?
        WHERE c.id = ? AND c.business_id = ?`,
      [assignedLocationIds[0], result.insertId, businessId]
    );
    const [formatted] = await formatCategoriesWithLocations(newCat);

    return res.status(201).json({
      success: true,
      message: 'Category created successfully.',
      category: formatted,
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('addCategory error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  } finally {
    if (conn) conn.release();
  }
}

// ─────────────────────────────────────────
// GET /api/categories - Get Categories
// ─────────────────────────────────────────
async function getCategories(req, res) {
  try {
    const businessId = req.businessId;
    const { page = 1, limit = 20, search = '', all = 'false', status = '' } = req.query;
    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const locFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
    const ovJoin = singleLocId
      ? { joinSql: 'INNER JOIN category_locations loc_ov ON loc_ov.category_id = c.id AND loc_ov.location_id = ?', params: [singleLocId] }
      : buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'loc_ov', req);

    const joinSql = ovJoin.joinSql;
    const selectFields = `c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
         COALESCE(loc_ov.display_order, 0) AS display_order,
         c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id`;
    const whereBase = singleLocId ? 'c.business_id = ?' : `c.business_id = ? AND ${locFilter.clause}`;
    const baseParams = singleLocId ? [...ovJoin.params, businessId] : [...ovJoin.params, businessId, ...locFilter.params];
    const effectiveStatusExpr = "COALESCE(loc_ov.status, 'Active')";
    const effectiveOrderExpr = 'COALESCE(loc_ov.display_order, 0)';

    if (all === 'true') {
      let allSql = `SELECT ${selectFields} FROM categories c ${joinSql} WHERE ${whereBase}`;
      const allParams = [...baseParams];
      if (status) {
        allSql += ` AND ${effectiveStatusExpr} = ?`;
        allParams.push(status);
      }
      allSql += ` ORDER BY ${effectiveOrderExpr} ASC, c.name ASC`;
      const [allRows] = await db.execute(allSql, allParams);
      const formattedAll = await formatCategoriesWithLocations(allRows);
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: req.locationId,
        categories: formattedAll,
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 20);
    const offset = (pageNum - 1) * limitNum;

    let countSql = `SELECT COUNT(*) as total FROM categories c ${joinSql} WHERE ${whereBase}`;
    let dataSql = `SELECT ${selectFields} FROM categories c ${joinSql} WHERE ${whereBase}`;
    const queryParams = [...baseParams];

    if (status) {
      countSql += ` AND ${effectiveStatusExpr} = ?`;
      dataSql += ` AND ${effectiveStatusExpr} = ?`;
      queryParams.push(status);
    }

    if (search && String(search).trim() !== '') {
      const term = `%${String(search).trim()}%`;
      countSql += ' AND (c.name LIKE ? OR c.description LIKE ?)';
      dataSql += ' AND (c.name LIKE ? OR c.description LIKE ?)';
      queryParams.push(term, term);
    }

    dataSql += ` ORDER BY ${effectiveOrderExpr} ASC, c.created_at DESC LIMIT ${limitNum} OFFSET ${offset}`;

    const [countResult] = await db.execute(countSql, queryParams);
    const total = countResult[0].total;

    const [rows] = await db.execute(dataSql, queryParams);
    const formattedRows = await formatCategoriesWithLocations(rows);
    const totalPages = Math.ceil(total / limitNum) || 1;

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: req.locationId,
      categories: formattedRows,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      },
    });
  } catch (error) {
    console.error('getCategories error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/categories/:id - Get Category by ID
// ─────────────────────────────────────────
async function getCategoryById(req, res) {
  try {
    const businessId = req.businessId;
    const { id } = req.params;
    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;

    let rows;
    if (singleLocId) {
      [rows] = await db.execute(
        `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
                COALESCE(loc_ov.display_order, 0) AS display_order,
                c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
           FROM categories c
           INNER JOIN category_locations loc_ov ON loc_ov.category_id = c.id AND loc_ov.location_id = ?
          WHERE c.id = ? AND c.business_id = ?`,
        [singleLocId, id, businessId]
      );
    } else {
      const locFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
      const ovJoin = buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'loc_ov', req);
      [rows] = await db.execute(
        `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
                COALESCE(loc_ov.display_order, 0) AS display_order,
                c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
           FROM categories c
           ${ovJoin.joinSql}
          WHERE c.id = ? AND c.business_id = ? AND ${locFilter.clause}`,
        [...ovJoin.params, id, businessId, ...locFilter.params]
      );
    }

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Category not found.',
      });
    }

    const [formatted] = await formatCategoriesWithLocations(rows);
    return res.status(200).json({
      success: true,
      category: formatted,
    });
  } catch (error) {
    console.error('getCategoryById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// PUT /api/categories/:id - Update Category
// ─────────────────────────────────────────
async function updateCategory(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const { id } = req.params;
    const { name, description, status, display_order, edit_scope, update_master } = req.body;

    const [existingRows] = await db.execute(
      'SELECT * FROM categories WHERE id = ? AND business_id = ?',
      [id, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Category not found for this business.',
      });
    }
    const existing = existingRows[0];

    if (req.user && req.user.role === 'Staff') {
      const locAccessFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
      const [authHit] = await db.execute(
        `SELECT c.id FROM categories c WHERE c.id = ? AND ${locAccessFilter.clause}`,
        [id, ...locAccessFilter.params]
      );
      if (authHit.length === 0) {
        return res.status(403).json({ success: false, message: 'Forbidden: Category outside your authorized locations.' });
      }
    }

    const scope = String(edit_scope || '').trim().toLowerCase();
    const newLocationAssignments = parseNewLocationAssignments(req.body.new_location_assignments);
    const targetLocId = resolveTargetLocationIdFromReq(req);

    const [defaultOvRows] = await db.execute(
      'SELECT location_id, status, display_order FROM category_locations WHERE category_id = ? ORDER BY location_id ASC',
      [id]
    );
    const fallbackOv = (targetLocId && defaultOvRows.find((r) => Number(r.location_id) === Number(targetLocId)))
      || defaultOvRows[0]
      || { status: 'Active', display_order: 0 };

    const categoryStatus = status !== undefined
      ? (status === 'Inactive' ? 'Inactive' : 'Active')
      : (fallbackOv.status || 'Active');
    const displayOrder = parseDisplayOrder(display_order, Number(fallbackOv.display_order ?? 0));

    if (scope === 'assign_locations') {
      if (newLocationAssignments.length === 0) {
        return res.status(400).json({ success: false, message: 'At least one new location assignment is required.' });
      }
      let baseValues = {
        status: fallbackOv.status || 'Active',
        display_order: Number(fallbackOv.display_order ?? 0),
      };
      const baseLocId = parseInt(req.body.base_location_id, 10) || targetLocId;
      if (baseLocId) {
        const [ovRows] = await db.execute(
          'SELECT status, display_order FROM category_locations WHERE category_id = ? AND location_id = ? LIMIT 1',
          [id, baseLocId]
        );
        if (ovRows.length > 0) {
          baseValues = {
            status: ovRows[0].status || 'Active',
            display_order: ovRows[0].display_order != null ? Number(ovRows[0].display_order) : 0,
          };
        }
      }
      conn = await db.getConnection();
      await conn.beginTransaction();
      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'category_locations',
        fkColumn: 'category_id',
        businessId,
        entityId: id,
        currentValues: baseValues,
        newLocationAssignments,
        allowedCols: CATEGORY_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }
      await conn.commit();

      const ovJoin = buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'loc_ov', req);
      const [updated] = await db.execute(
        `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
                COALESCE(loc_ov.display_order, 0) AS display_order,
                c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
           FROM categories c
           ${ovJoin.joinSql}
          WHERE c.id = ? AND c.business_id = ?`,
        [...ovJoin.params, id, businessId]
      );
      const [formatted] = await formatCategoriesWithLocations(updated);
      return res.status(200).json({
        success: true,
        message: 'Category assigned to selected location(s) successfully.',
        category: formatted,
      });
    }

    if (scope === 'location') {
      if (!targetLocId) {
        return res.status(400).json({ success: false, message: 'Target location_id is required for location-scoped edit.' });
      }
      const locCheck = await resolveWriteLocationIds({ ...req, body: { ...req.body, location_id: targetLocId } }, { multi: false, requireActive: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }

      conn = await db.getConnection();
      await conn.beginTransaction();

      if (update_master === true && name !== undefined) {
        const trimmedName = String(name).trim();
        if (!trimmedName) {
          await conn.rollback();
          return res.status(400).json({ success: false, message: 'Category name is required.' });
        }
        const [duplicate] = await conn.execute(
          'SELECT id FROM categories WHERE LOWER(name) = LOWER(?) AND id != ? AND business_id = ?',
          [trimmedName, id, businessId]
        );
        if (duplicate.length > 0) {
          await conn.rollback();
          return res.status(409).json({ success: false, message: 'Category name already exists for this business.' });
        }
        await conn.execute(
          'UPDATE categories SET name = ?, description = ? WHERE id = ? AND business_id = ?',
          [trimmedName, description !== undefined ? (description ? String(description).trim() : null) : existing.description, id, businessId]
        );
      }

      const locValues = { status: categoryStatus, display_order: displayOrder };
      const applyRes = await applyLocationScopedEdit(conn, {
        junctionTable: 'category_locations',
        fkColumn: 'category_id',
        businessId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: locValues,
        newLocationAssignments,
        allowedCols: CATEGORY_OVERRIDE_COLS,
        user: req.user,
      });
      if (!applyRes.valid) {
        await conn.rollback();
        return res.status(applyRes.statusCode || 400).json({ success: false, message: applyRes.message });
      }

      await conn.commit();

      const [updated] = await db.execute(
        `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
                COALESCE(loc_ov.display_order, 0) AS display_order,
                c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
           FROM categories c
           LEFT JOIN category_locations loc_ov ON loc_ov.category_id = c.id AND loc_ov.location_id = ?
          WHERE c.id = ? AND c.business_id = ?`,
        [targetLocId, id, businessId]
      );
      const [formatted] = await formatCategoriesWithLocations(updated);
      return res.status(200).json({
        success: true,
        message: 'Category updated for selected location.',
        category: formatted,
      });
    }

    // Legacy / master edit flow
    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Category name is required.',
      });
    }
    const trimmedName = String(name).trim();

    let nextLocationIds = null;
    if (req.body.location_ids !== undefined || req.body.location_id !== undefined) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      nextLocationIds = locCheck.locationIds;
    }

    const [duplicate] = await db.execute(
      'SELECT id FROM categories WHERE LOWER(name) = LOWER(?) AND id != ? AND business_id = ?',
      [trimmedName, id, businessId]
    );
    if (duplicate.length > 0) {
      return res.status(409).json({
        success: false,
        message: 'Category name already exists for this business.',
      });
    }

    conn = await db.getConnection();
    await conn.beginTransaction();

    await conn.execute(
      `UPDATE categories
          SET name = ?, description = ?
        WHERE id = ? AND business_id = ?`,
      [
        trimmedName,
        description ? String(description).trim() : null,
        id,
        businessId,
      ]
    );

    if (nextLocationIds) {
      await syncEntityLocations(conn, 'category_locations', 'category_id', businessId, id, nextLocationIds);
    }

    const locIdsToUpdate = nextLocationIds || await getEntityLocationIds(conn, 'category_locations', 'category_id', id);
    if (locIdsToUpdate.length > 0 && (status !== undefined || display_order !== undefined || nextLocationIds)) {
      const ovValues = { status: categoryStatus, display_order: displayOrder };
      await upsertEntityLocationOverrides(
        conn,
        'category_locations',
        'category_id',
        businessId,
        id,
        locIdsToUpdate.map((lid) => ({ location_id: lid, values: ovValues })),
        CATEGORY_OVERRIDE_COLS
      );
    }

    await conn.commit();

    const ovJoin = buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'loc_ov', req);
    const [updated] = await db.execute(
      `SELECT c.id, c.name, c.description, COALESCE(loc_ov.status, 'Active') AS status,
              COALESCE(loc_ov.display_order, 0) AS display_order,
              c.created_at, COALESCE(loc_ov.updated_at, c.updated_at) AS updated_at, c.business_id
         FROM categories c
         ${ovJoin.joinSql}
        WHERE c.id = ? AND c.business_id = ?`,
      [...ovJoin.params, id, businessId]
    );
    const [formatted] = await formatCategoriesWithLocations(updated);

    return res.status(200).json({
      success: true,
      message: 'Category updated successfully.',
      category: formatted,
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('updateCategory error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  } finally {
    if (conn) conn.release();
  }
}

// ─────────────────────────────────────────
// DELETE /api/categories/:id - Delete Category
// ─────────────────────────────────────────
async function deleteCategory(req, res) {
  let conn;
  try {
    const businessId = req.businessId;
    const { id } = req.params;

    const [existing] = await db.execute(
      'SELECT id FROM categories WHERE id = ? AND business_id = ?',
      [id, businessId]
    );
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Category not found for this business.',
      });
    }

    if (req.user && req.user.role === 'Staff') {
      const locAccessFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
      const [authHit] = await db.execute(
        `SELECT c.id FROM categories c WHERE c.id = ? AND ${locAccessFilter.clause}`,
        [id, ...locAccessFilter.params]
      );
      if (authHit.length === 0) {
        return res.status(403).json({ success: false, message: 'Forbidden: Category outside your authorized locations.' });
      }
    }

    conn = await db.getConnection();
    await conn.beginTransaction();
    await conn.execute('DELETE FROM category_locations WHERE category_id = ? AND business_id = ?', [id, businessId]);
    await conn.execute('DELETE FROM categories WHERE id = ? AND business_id = ?', [id, businessId]);
    await conn.commit();

    return res.status(200).json({
      success: true,
      message: 'Category deleted successfully.',
    });
  } catch (error) {
    if (conn) await conn.rollback().catch(() => {});
    console.error('deleteCategory error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  } finally {
    if (conn) conn.release();
  }
}

module.exports = {
  addCategory,
  getCategories,
  getCategoryById,
  updateCategory,
  deleteCategory,
};
