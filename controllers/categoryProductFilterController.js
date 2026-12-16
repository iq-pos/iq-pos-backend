const db = require('../config/db');
const { formatProductServingSchedule } = require('../utils/servingScheduleHelper');
const { formatProductTaxFields } = require('../utils/taxHelper');
const { attachModifierSetsToFormattedProducts } = require('../utils/modifierHelper');
const { attachVariationsToProducts } = require('../utils/variationHelper');
const {
  PRODUCT_OVERRIDE_COLS,
  buildDefaultOverrideJoinSql,
  buildEffectiveProductSelectSql,
  buildJunctionLocationFilterSql,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
} = require('../utils/locationValidator');

// ─────────────────────────────────────────
// HELPER FUNCTIONS FOR COMBOS
// ─────────────────────────────────────────
async function getComboItemsForProduct(comboId, locationId = null) {
  try {
    const ovJoin = locationId
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [locationId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {});
    const sql = `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
       FROM combo_items ci
       JOIN products p ON ci.item_product_id = p.id
       ${ovJoin.joinSql}
       LEFT JOIN categories c ON p.category_id = c.id
      WHERE ci.combo_id = ? ORDER BY p.id ASC`;
    const params = [...ovJoin.params, comboId];
    const [rows] = await db.execute(sql, params);

    const formattedItems = [];
    for (let item of rows) {
      const formatted = { ...item, ...formatProductServingSchedule(item) };
      formatted.price = parseFloat(formatted.price) || 0.0;
      formatted.product_type = formatted.product_type || 'normal';
      formatted.modifiers = [];
      formatted.modifier_sets = [];
      formattedItems.push(formatted);
    }
    return formattedItems;
  } catch (err) {
    return [];
  }
}

const STOCK_STATUSES = ['InStock', 'OutOfStock'];

function normalizeStockStatus(value, fallback = 'InStock') {
  if (value === undefined || value === null) return fallback;
  return STOCK_STATUSES.includes(value) ? value : fallback;
}

function normalizeImageUrl(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (trimmed === '') return null;
  const match = trimmed.match(/\/uploads\/[^?#\s]+/);
  if (match) {
    return match[0];
  }
  return trimmed;
}

async function formatProduct(p, options = {}) {
  if (!p) return null;
  const product = { ...p, ...formatProductServingSchedule(p) };
  product.price = parseFloat(product.price) || 0.0;
  product.product_type = product.product_type || 'normal';
  product.stock_status = normalizeStockStatus(product.stock_status);
  product.image_url = normalizeImageUrl(product.image_url);
  Object.assign(product, formatProductTaxFields(product));

  product.modifiers = [];
  product.has_variations = Boolean(product.has_variations);
  product.variations = [];
  product.variation_attributes = [];

  if (product.product_type === 'combo') {
    product.combo_items = await getComboItemsForProduct(product.id, options.locationId || null);
  } else {
    product.combo_items = [];
  }

  if (options.locationId) {
    product.location_id = Number(options.locationId);
  }

  product.modifier_sets = [];
  if (!options.skipModifierSets) {
    await attachModifierSetsToFormattedProducts(db, product.business_id, [product], {
      locationId: options.locationId || null,
    });
  }

  return product;
}

// ─────────────────────────────────────────
// GET /api/category-products - Category-Wise Product Filtering with Pagination
// ─────────────────────────────────────────
/**
 * Retrieves products filtered by category with pagination.
 *
 * Query parameters:
 *  - category_id / categoryId: Category ID (or 'all' / '' / 0 for all categories)
 *  - page: Page number (1-based, default 1)
 *  - limit: Items per page (default 20)
 *  - search: Search query string (name, SKU, barcode, brand, subtitle)
 *  - status: 'Active' or 'Inactive'
 *  - product_type: 'normal', 'modifier', or 'combo'
 */
async function getProductsByCategory(req, res) {
  try {
    const rawCategoryId = req.params.categoryId || req.query.category_id || req.query.categoryId;
    const businessId = req.businessId || req.query.business_id || req.headers['x-business-id'] || req.user?.business_id || req.body?.business_id;
    const {
      page = 1,
      limit = 20,
      search = '',
      status = '',
      product_type = '',
    } = req.query;

    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const catLocFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);

    const readLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const singleLoc = Boolean(readLocId);

    const isAllCategories =
      !rawCategoryId ||
      rawCategoryId === 'all' ||
      rawCategoryId === 'All' ||
      rawCategoryId === '0' ||
      rawCategoryId === 0;

    let targetCategoryId = null;
    let selectedCategory = null;

    if (!isAllCategories) {
      const parsedId = parseInt(rawCategoryId, 10);
      if (isNaN(parsedId)) {
        return res.status(400).json({
          success: false,
          message: 'Invalid category ID.',
        });
      }
      targetCategoryId = parsedId;

      // Verify category existence & location access
      const catOvJoin = singleLoc
        ? {
            joinSql: 'LEFT JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?',
            params: [readLocId],
          }
        : buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'cl_ov', req);
      const catSelectSql = `SELECT c.id, c.business_id, c.name, c.description,
                COALESCE(cl_ov.status, 'Active') AS status,
                COALESCE(cl_ov.display_order, 0) AS display_order,
                c.created_at, COALESCE(cl_ov.updated_at, c.updated_at) AS updated_at
           FROM categories c
           ${catOvJoin.joinSql}
          WHERE c.id = ? AND c.business_id = ? AND ${catLocFilter.clause}`;
      const catSelectParams = [...catOvJoin.params, targetCategoryId, businessId, ...catLocFilter.params];
      const [catRows] = await db.execute(catSelectSql, catSelectParams);
      if (catRows.length === 0) {
        return res.status(404).json({
          success: false,
          message: 'Category not found.',
        });
      }
      selectedCategory = catRows[0];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 20);
    const offset = (pageNum - 1) * limitNum;

    const prodOvJoin = singleLoc
      ? {
          joinSql: ' LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    let countSql = `SELECT COUNT(*) as total
                    FROM products p
                    LEFT JOIN categories c ON p.category_id = c.id
                    ${prodOvJoin.joinSql}`;

    let dataSql = `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
                   FROM products p
                   LEFT JOIN categories c ON p.category_id = c.id
                   ${prodOvJoin.joinSql}`;

    const whereClauses = [`${prodLocFilter.clause}`];
    const queryParams = [...prodOvJoin.params, ...prodLocFilter.params];

    if (businessId && String(businessId).trim() !== '') {
      whereClauses.push('p.business_id = ?');
      queryParams.push(String(businessId).trim());
    }

    // Filter by category if a specific category was requested
    if (targetCategoryId !== null) {
      whereClauses.push('p.category_id = ?');
      queryParams.push(targetCategoryId);
    }

    if (search && String(search).trim() !== '') {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(
        `(p.name LIKE ? OR p.sku LIKE ? OR p.brand LIKE ? OR p.subtitle LIKE ? OR p.barcode LIKE ?
          OR EXISTS (
            SELECT 1 FROM product_variations pv_s
            WHERE pv_s.product_id = p.id AND pv_s.is_deleted = 0
              AND (pv_s.sku LIKE ? OR pv_s.barcode LIKE ? OR pv_s.combination_label LIKE ?)
          ))`
      );
      queryParams.push(term, term, term, term, term, term, term, term);
    }

    if (status && (status === 'Active' || status === 'Inactive')) {
      whereClauses.push("COALESCE(pl_ov.status, 'Active') = ?");
      queryParams.push(status);
    }

    if (product_type && ['normal', 'modifier', 'combo'].includes(product_type)) {
      whereClauses.push('p.product_type = ?');
      queryParams.push(product_type);
    }

    if (whereClauses.length > 0) {
      const whereStr = ' WHERE ' + whereClauses.join(' AND ');
      countSql += whereStr;
      dataSql += whereStr;
    }

    dataSql += ` ORDER BY p.created_at DESC LIMIT ${limitNum} OFFSET ${offset}`;

    const [countResult] = await db.execute(countSql, queryParams);
    const total = countResult[0]?.total || 0;

    const [rows] = await db.execute(dataSql, queryParams);
    const rowIds = rows.map((r) => r.id);
    const [prodLocMap, prodOvMap] = await Promise.all([
      hydrateLocationsMap('product_locations', 'product_id', rowIds),
      hydrateLocationOverridesMap('product_locations', 'product_id', rowIds, PRODUCT_OVERRIDE_COLS),
    ]);
    const formattedProducts = await Promise.all(
      rows.map(async (row) => {
        const fp = await formatProduct(row, { skipModifierSets: true, locationId: readLocId });
        const locs = prodLocMap.get(Number(row.id)) || [];
        fp.location_ids = locs.map((l) => l.id);
        fp.locations = locs;
        fp.location_overrides = prodOvMap.get(Number(row.id)) || [];
        return fp;
      })
    );
    await attachModifierSetsToFormattedProducts(db, businessId, formattedProducts, {
      locationId: readLocId,
    });
    await attachVariationsToProducts(db, businessId, formattedProducts, {
      locationId: readLocId,
      allowedLocationIds: req.locationScope === 'all' ? req.locationIds || [] : null,
      includeLocationOverrides: true,
    });
    const totalPages = Math.ceil(total / limitNum) || 1;

    // Fetch categories & product counts scoped to authorized location(s)
    const catsCountOvJoin = singleLoc
      ? {
          joinSql: 'LEFT JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?',
          params: [readLocId],
        }
      : buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'cl_ov', req);
    const [allCategoriesWithCounts] = await db.execute(
      `SELECT c.id, c.business_id, c.name, c.description,
              COALESCE(MAX(cl_ov.status), 'Active') AS status,
              COALESCE(MAX(cl_ov.display_order), 0) AS display_order,
              c.created_at, COALESCE(MAX(cl_ov.updated_at), c.updated_at) AS updated_at,
              COUNT(p.id) AS product_count
         FROM categories c
         ${catsCountOvJoin.joinSql}
         LEFT JOIN products p ON c.id = p.category_id AND p.business_id = ? AND ${prodLocFilter.clause}
        WHERE c.business_id = ? AND ${catLocFilter.clause}
        GROUP BY c.id
        ORDER BY COALESCE(MAX(cl_ov.display_order), 0) ASC, c.name ASC`,
      [...catsCountOvJoin.params, businessId, ...prodLocFilter.params, businessId, ...catLocFilter.params]
    );

    const [statTotalProds] = await db.execute(
      `SELECT COUNT(*) as cnt FROM products p WHERE p.business_id = ? AND ${prodLocFilter.clause}`,
      [businessId, ...prodLocFilter.params]
    );
    const [statCategories] = await db.execute(
      `SELECT COUNT(*) as cnt FROM categories c WHERE c.business_id = ? AND ${catLocFilter.clause}`,
      [businessId, ...catLocFilter.params]
    );
    const [statActiveItems] = await db.execute(
      `SELECT COUNT(*) as cnt
         FROM products p
         ${prodOvJoin.joinSql}
        WHERE p.business_id = ? AND COALESCE(pl_ov.status, 'Active') = 'Active' AND ${prodLocFilter.clause}`,
      [...prodOvJoin.params, businessId, ...prodLocFilter.params]
    );

    return res.status(200).json({
      success: true,
      ...(businessId ? { business_id: String(businessId).trim() } : {}),
      location_id: req.locationId,
      selected_category: selectedCategory,
      products: formattedProducts,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      },
      categories: allCategoriesWithCounts,
      stats: {
        totalProducts: statTotalProds[0]?.cnt || 0,
        totalCategories: statCategories[0]?.cnt || 0,
        activeItems: statActiveItems[0]?.cnt || 0,
        categoryProducts: total,
      },
    });
  } catch (error) {
  console.error('getProductsByCategory error:', error);
  return res.status(500).json({
    success: false,
    message: 'Internal server error.',
  });
}
}

module.exports = {
  getProductsByCategory,
};
