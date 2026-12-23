const QRCode = require('qrcode');
const db = require('../config/db');
const {
  getDefaultBusinessId,
  resolveBusinessIdFromReq,
  validateBusinessId,
} = require('../utils/businessValidator');
const { validateDynamicQrToken } = require('../services/dynamicQrService');
const {
  DEFAULT_SMART_ORDERING_BASE_URL,
  normalizeSmartOrderingBaseUrl,
} = require('../utils/customerSettingsHelper');
const {
  fetchTaxesForBusiness,
  fetchTaxGroupsForBusiness,
  getBusinessTaxConfig,
  getProductTaxFeatureState,
  deriveLocationTaxMode,
  formatProductTaxFields,
} = require('../utils/taxHelper');
const {
  attachModifierSetsToFormattedProducts,
} = require('../utils/modifierHelper');
const { attachVariationsToProducts } = require('../utils/variationHelper');
const {
  PRODUCT_OVERRIDE_COLS,
  buildEffectiveProductSelectSql,
  extractRawLocationId,
  isAllLocationsToken,
  buildLocationFilterSql,
  buildOptionalLocationFilterSql,
  buildJunctionLocationFilterSql,
  resolveWriteLocationIds,
  getDefaultLocationForBusiness,
  buildDefaultOverrideJoinSql,
} = require('../utils/locationValidator');

function buildActiveCategoryForLocationSql(catAlias = 'c', prodAlias = 'p', catLocAlias = 'cl_ov') {
  return ` AND (${prodAlias}.category_id IS NULL OR ${catAlias}.id IS NULL OR (COALESCE(${catLocAlias}.status, 'Active') = 'Active' AND (${catLocAlias}.category_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM category_locations cl_any WHERE cl_any.category_id = ${catAlias}.id))))`;
}

async function resolveSmartOrderLocation(req, businessId) {
  if (req.locationScope === 'all') {
    return {
      locationId: null,
      allowedLocationIds: Array.isArray(req.locationIds) ? req.locationIds : null,
    };
  }
  if (req.locationScope === 'single' && req.locationId) {
    return { locationId: Number(req.locationId), allowedLocationIds: null };
  }
  const rawTableId = req.query?.tableId || req.query?.table_id || req.body?.table_id || null;
  if (rawTableId && !isNaN(parseInt(rawTableId, 10))) {
    const [tRows] = await db.execute(
      'SELECT location_id FROM tables WHERE id = ? AND business_id = ? LIMIT 1',
      [parseInt(rawTableId, 10), businessId]
    );
    if (tRows.length > 0 && tRows[0].location_id) {
      return { locationId: Number(tRows[0].location_id), allowedLocationIds: null };
    }
  }
  const defLoc = await getDefaultLocationForBusiness(businessId, db);
  return { locationId: defLoc ? Number(defLoc.id) : null, allowedLocationIds: null };
}

/**
 * Attach combo items and centralized `modifier_sets` (plus flattened `modifiers`
 * compatibility array) onto a batch of Smart Ordering products in one pass.
 */
async function hydrateSmartOrderProducts(products, businessId, { normalizeTopSelling = false, locationId = null } = {}) {
  if (!Array.isArray(products) || products.length === 0) return products;

  const singleLoc = Boolean(locationId);
  for (const prod of products) {
    if (normalizeTopSelling) {
      prod.price = parseFloat(prod.price || 0);
      prod.total_sold_qty = parseInt(prod.total_sold_qty, 10) || 0;
    }
    prod.product_type = prod.product_type || 'normal';
    Object.assign(prod, formatProductTaxFields(prod));
    prod.modifiers = [];

    if (prod.product_type === 'combo') {
      const comboDefJoin = !singleLoc
        ? buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {})
        : null;
      const comboSql = singleLoc
        ? `SELECT ci.id AS combo_item_id, p.id, p.id AS item_product_id, p.business_id,
                  p.name, COALESCE(pl_ov.price, 0) AS price, p.category_id,
                  c.name AS category_name, p.product_type
           FROM combo_items ci
           JOIN products p ON ci.item_product_id = p.id
           LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
           LEFT JOIN categories c ON p.category_id = c.id
           WHERE ci.combo_id = ?
           ORDER BY p.id ASC`
        : `SELECT ci.id AS combo_item_id, p.id, p.id AS item_product_id, p.business_id,
                  p.name, COALESCE(pl_ov.price, 0) AS price, p.category_id, c.name AS category_name, p.product_type
           FROM combo_items ci
           JOIN products p ON ci.item_product_id = p.id
           ${comboDefJoin.joinSql}
           LEFT JOIN categories c ON p.category_id = c.id
           WHERE ci.combo_id = ?
           ORDER BY p.id ASC`;
      const comboParams = singleLoc ? [Number(locationId), prod.id] : [prod.id];
      const [comboItems] = await db.execute(comboSql, comboParams);
      prod.combo_items = comboItems.map((ci) => ({
        id: Number(ci.id),
        combo_item_id: Number(ci.combo_item_id),
        item_product_id: Number(ci.item_product_id),
        business_id: ci.business_id ? String(ci.business_id).trim() : String(businessId),
        category_id: ci.category_id != null ? Number(ci.category_id) : null,
        category_name: ci.category_name || null,
        product_type: ci.product_type || 'normal',
        name: ci.name,
        price: parseFloat(ci.price || 0),
        modifiers: [],
        modifier_sets: [],
      }));
    } else {
      prod.combo_items = [];
    }

    prod.modifier_sets = [];
  }

  await attachModifierSetsToFormattedProducts(db, businessId, products, {
    locationId: locationId || null,
  });
  await attachVariationsToProducts(db, businessId, products, {
    locationId: locationId || null,
    activeOnly: true,
  });
  return products;
}

/**
 * GET /api/smart-order/products
 * Dedicated 20-product paginated endpoint for Smart Ordering web app.
 * Query params: page (default 1), limit (default 20), category_id (optional), business_id (optional)
 */
async function getSmartOrderProducts(req, res) {
  try {
    const {
      page = 1,
      limit = 20,
      category_id = '',
    } = req.query;

    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(rawBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const effectiveBiz = String(bizValidation.businessId).trim();

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.max(1, parseInt(limit, 10) || 20);
    const offset = (pageNum - 1) * limitNum;

    const { locationId, allowedLocationIds } = await resolveSmartOrderLocation(req, effectiveBiz);

    const singleLoc = Boolean(locationId);
    const defProdJoin = !singleLoc
      ? buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {})
      : null;
    const plJoin = singleLoc
      ? ' INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? LEFT JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?'
      : ` ${defProdJoin.joinSql}`;
    const catLocCond = singleLoc ? buildActiveCategoryForLocationSql('c', 'p', 'cl_ov') : '';
    const statusCond = singleLoc ? "COALESCE(pl_ov.status, 'Active') = 'Active'" : "COALESCE(pl_ov.status, 'Active') = 'Active'";
    let sql = `
      SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id${plJoin}
      WHERE ${statusCond}${catLocCond}
    `;
    let countSql = `
      SELECT COUNT(*) AS total
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id${plJoin}
      WHERE ${statusCond}${catLocCond}
    `;
    const params = singleLoc ? [locationId, locationId] : [...defProdJoin.params];
    const countParams = singleLoc ? [locationId, locationId] : [...defProdJoin.params];

    sql += ' AND p.business_id = ?';
    countSql += ' AND p.business_id = ?';
    params.push(effectiveBiz);
    countParams.push(effectiveBiz);

    if (!singleLoc && Array.isArray(allowedLocationIds)) {
      if (allowedLocationIds.length === 0) {
        return res.status(200).json({
          success: true,
          products: [],
          pagination: { total: 0, page: pageNum, limit: limitNum, totalPages: 1 },
        });
      }
      const ph = allowedLocationIds.map(() => '?').join(', ');
      sql += ` AND EXISTS (SELECT 1 FROM product_locations pl WHERE pl.product_id = p.id AND pl.location_id IN (${ph}))`;
      countSql += ` AND EXISTS (SELECT 1 FROM product_locations pl WHERE pl.product_id = p.id AND pl.location_id IN (${ph}))`;
      params.push(...allowedLocationIds);
      countParams.push(...allowedLocationIds);
    }

    if (category_id && category_id !== 'all' && !isNaN(parseInt(category_id, 10))) {
      sql += ' AND p.category_id = ?';
      countSql += ' AND p.category_id = ?';
      params.push(parseInt(category_id, 10));
      countParams.push(parseInt(category_id, 10));
    }

    sql += ` ORDER BY p.category_id ASC, p.id ASC LIMIT ${limitNum} OFFSET ${offset}`;

    const [products] = await db.execute(sql, params);
    const [countResult] = await db.execute(countSql, countParams);
    const total = countResult[0].total;

    // Attach centralized modifier sets, flattened modifiers compatibility field, and combo items
    await hydrateSmartOrderProducts(products, effectiveBiz, { locationId });

    return res.status(200).json({
      success: true,
      products,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (error) {
    console.error('getSmartOrderProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch smart order products.',
    });
  }
}

/**
 * GET /api/smart-order/products/search
 * Search endpoint for Smart Ordering searching name, SKU, barcode, category.
 * Query params: q (search query string)
 */
async function searchSmartOrderProducts(req, res) {
  try {
    const { q = '', query = '' } = req.query;
    const searchTerm = String(q || query).trim();
    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(rawBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const effectiveBiz = String(bizValidation.businessId).trim();

    if (!searchTerm) {
      return res.status(200).json({
        success: true,
        products: [],
        count: 0,
      });
    }

    const { locationId, allowedLocationIds } = await resolveSmartOrderLocation(req, effectiveBiz);
    const wildcard = `%${searchTerm}%`;
    const singleLoc = Boolean(locationId);
    const defProdJoin = !singleLoc
      ? buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {})
      : null;
    const params = singleLoc ? [locationId, locationId, effectiveBiz] : [...defProdJoin.params, effectiveBiz];
    let locSql = '';
    const plJoin = singleLoc
      ? ' INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? LEFT JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?'
      : ` ${defProdJoin.joinSql}`;
    const catLocCond = singleLoc ? buildActiveCategoryForLocationSql('c', 'p', 'cl_ov') : '';
    if (!singleLoc && Array.isArray(allowedLocationIds)) {
      if (allowedLocationIds.length === 0) {
        return res.status(200).json({ success: true, products: [], count: 0 });
      }
      locSql = ` AND EXISTS (SELECT 1 FROM product_locations pl WHERE pl.product_id = p.id AND pl.location_id IN (${allowedLocationIds.map(() => '?').join(', ')}))`;
      params.push(...allowedLocationIds);
    }

    let sql = `
      SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id${plJoin}
      WHERE COALESCE(pl_ov.status, 'Active') = 'Active' AND p.business_id = ?${catLocCond}${locSql}
        AND (
          p.name LIKE ?
          OR p.sku LIKE ?
          OR p.barcode LIKE ?
          OR p.subtitle LIKE ?
          OR c.name LIKE ?
          OR EXISTS (
            SELECT 1 FROM product_variations pv_s
            WHERE pv_s.product_id = p.id AND pv_s.is_deleted = 0
              AND (pv_s.sku LIKE ? OR pv_s.barcode LIKE ? OR pv_s.combination_label LIKE ?)
          )
        )
      ORDER BY p.name ASC
      LIMIT 50
    `;
    params.push(wildcard, wildcard, wildcard, wildcard, wildcard, wildcard, wildcard, wildcard);

    const [products] = await db.execute(sql, params);

    await hydrateSmartOrderProducts(products, effectiveBiz, { locationId });

    return res.status(200).json({
      success: true,
      products,
      count: products.length,
    });
  } catch (error) {
    console.error('searchSmartOrderProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to search products.',
    });
  }
}

// GET /api/smart-order/qr?mode=signup|takeaway
async function getSmartOrderQR(req, res) {
  try {
    const { mode = 'signup' } = req.query;
    const isTakeaway = String(mode).toLowerCase() === 'takeaway';

    const reqBiz = resolveBusinessIdFromReq(req);
    if (!reqBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(reqBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const businessId = String(bizValidation.businessId).trim();
    const { locationId } = await resolveSmartOrderLocation(req, businessId);
    const resolvedLocId = locationId || (await getDefaultLocationForBusiness(businessId, db))?.id || null;

    // Retrieve configured base URL scoped to business & location
    const [settingRows] = resolvedLocId
      ? await db.execute(
          "SELECT setting_value FROM settings WHERE setting_key = 'smart_ordering_base_url' AND business_id = ? AND location_id = ? LIMIT 1",
          [businessId, resolvedLocId]
        )
      : await db.execute(
          "SELECT setting_value FROM settings WHERE setting_key = 'smart_ordering_base_url' AND business_id = ? LIMIT 1",
          [businessId]
        );
    let baseUrl = DEFAULT_SMART_ORDERING_BASE_URL;
    if (settingRows.length > 0 && settingRows[0].setting_value) {
      baseUrl = normalizeSmartOrderingBaseUrl(settingRows[0].setting_value);
    }

    const bizParam = `&business_id=${encodeURIComponent(businessId)}` + (resolvedLocId ? `&location_id=${resolvedLocId}` : '');
    const rawMode = String(req.query?.mode || '').trim().toLowerCase();
    const isDeliveryMode = rawMode === 'delivery';
    const targetUrl = isDeliveryMode
      ? `${baseUrl}/?delivery=${bizParam}`
      : (isTakeaway ? `${baseUrl}/?takeaway${bizParam}` : `${baseUrl}/?signup${bizParam}`);

    // Fetch company name dynamically for this specific business ID
    let businessName = 'Smart Ordering';
    if (businessId) {
      try {
        const [bizRows] = await db.execute(
          "SELECT company_name FROM businesses WHERE business_id = ? AND company_name IS NOT NULL AND company_name != '' LIMIT 1",
          [businessId]
        );
        if (bizRows.length > 0 && bizRows[0].company_name) {
          businessName = bizRows[0].company_name;
        }
      } catch (_) {}

      if (businessName === 'Smart Ordering') {
        const [userRows] = await db.execute(
          "SELECT company_name FROM users WHERE business_id = ? AND company_name IS NOT NULL AND company_name != '' LIMIT 1",
          [businessId]
        );
        if (userRows.length > 0 && userRows[0].company_name) {
          businessName = userRows[0].company_name;
        }
      }
    }

    const qrDataUrl = await QRCode.toDataURL(targetUrl, {
      width: 450,
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    const qrSvg = await QRCode.toString(targetUrl, {
      type: 'svg',
      margin: 2,
      color: { dark: '#111827', light: '#FFFFFF' },
    });

    return res.status(200).json({
      success: true,
      mode: isDeliveryMode ? 'Delivery' : (isTakeaway ? 'Takeaway' : 'Sign Up'),
      business_id: businessId,
      business_name: businessName,
      target_url: targetUrl,
      targetUrl: targetUrl,
      qr_url: targetUrl,
      qr_data_url: qrDataUrl,
      qr_svg: qrSvg,
    });
  } catch (error) {
    console.error('getSmartOrderQR error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to generate Smart Ordering QR code.',
    });
  }
}

/**
 * Helper to fetch Top 5 best-selling active products for a business from last 3 days.
 * Excludes Cancelled/Voided orders and refunded quantities.
 * Strictly filtered by business_id.
 */
async function getTopSellingProductsLast3Days(businessId, limit = 5, locationId = null, allowedLocationIds = null) {
  const limitNum = Math.max(1, Math.min(20, parseInt(limit, 10) || 5));
  const locSql = buildOptionalLocationFilterSql('o.location_id', { locationId, allowedLocationIds });
  const singleLoc = Boolean(locationId);
  const defProdJoin = !singleLoc
    ? buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {})
    : null;
  const plJoin = singleLoc
    ? ' INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?'
    : ` ${defProdJoin.joinSql}`;
  const prodLocParams = [];
  let prodLocSql = '';
  if (!singleLoc && Array.isArray(allowedLocationIds) && allowedLocationIds.length > 0) {
    prodLocSql = ` AND EXISTS (SELECT 1 FROM product_locations pl WHERE pl.product_id = p.id AND pl.location_id IN (${allowedLocationIds.map(() => '?').join(', ')}))`;
    prodLocParams.push(...allowedLocationIds);
  }

  const priceExpr = 'COALESCE(pl_ov.price, 0)';
  const statusExpr = "COALESCE(pl_ov.status, 'Active')";
  const stockExpr = 'COALESCE(st_ov.stock, 0)';
  const stockStatusExpr =
    "CASE WHEN COALESCE(pl_ov.track_stock, 0) = 1 THEN IF(COALESCE(st_ov.stock, 0) > 0, 'InStock', 'OutOfStock') ELSE COALESCE(pl_ov.stock_status, 'InStock') END";
  const trackStockExpr = 'COALESCE(pl_ov.track_stock, 0)';
  const ptEnabledExpr = 'COALESCE(pl_ov.product_tax_enabled, 0)';
  const ptTypeExpr = 'pl_ov.product_tax_type';
  const ptIdExpr = 'pl_ov.product_tax_id';
  const ptGroupIdExpr = 'pl_ov.product_tax_group_id';
  const ptNameExpr = 'pl_ov.product_tax_name';
  const ptPctExpr = 'pl_ov.product_tax_percentage';

  const sql = `
    SELECT 
      p.id, 
      p.name, 
      ${priceExpr} AS price, 
      p.image_url, 
      p.product_type, 
      p.category_id, 
      ${statusExpr} AS status, 
      ${stockExpr} AS stock,
      ${stockStatusExpr} AS stock_status,
      ${trackStockExpr} AS track_stock,
      ${ptEnabledExpr} AS product_tax_enabled,
      ${ptTypeExpr} AS product_tax_type,
      ${ptIdExpr} AS product_tax_id,
      ${ptGroupIdExpr} AS product_tax_group_id,
      ${ptNameExpr} AS product_tax_name,
      ${ptPctExpr} AS product_tax_percentage,
      p.brand,
      p.subtitle,
      c.name AS category_name,
      SUM(oi.quantity - COALESCE(oi.refunded_quantity, 0)) AS total_sold_qty
    FROM order_items oi
    INNER JOIN orders o ON oi.order_id = o.id
    INNER JOIN products p ON oi.product_id = p.id AND p.business_id = o.business_id${plJoin}
    LEFT JOIN stocks st_ov ON st_ov.business_id = p.business_id AND st_ov.location_id = pl_ov.location_id AND st_ov.product_id = p.id AND st_ov.variation_scope_id = 0
    LEFT JOIN categories c ON p.category_id = c.id${singleLoc ? ' LEFT JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?' : ''}
    WHERE o.business_id = ?${locSql.clause}
      AND o.order_status NOT IN ('Cancelled', 'Voided')
      AND (o.payment_status IS NULL OR o.payment_status != 'Cancelled')
      AND o.created_at >= DATE_SUB(NOW(), INTERVAL 3 DAY)
      AND ${statusExpr} = 'Active'${singleLoc ? buildActiveCategoryForLocationSql('c', 'p', 'cl_ov') : ''}${prodLocSql}
    GROUP BY 
      p.id, 
      p.name, 
      ${priceExpr}, 
      p.image_url, 
      p.product_type, 
      p.category_id, 
      ${statusExpr}, 
      ${stockExpr},
      ${stockStatusExpr},
      ${trackStockExpr},
      ${ptEnabledExpr},
      ${ptTypeExpr},
      ${ptIdExpr},
      ${ptGroupIdExpr},
      ${ptNameExpr},
      ${ptPctExpr},
      p.brand,
      p.subtitle,
      c.name
    HAVING total_sold_qty > 0
    ORDER BY total_sold_qty DESC, p.id ASC
    LIMIT ${limitNum}
  `;

  const queryParams = singleLoc
    ? [Number(locationId), Number(locationId), businessId, ...locSql.params, ...prodLocParams]
    : [...defProdJoin.params, businessId, ...locSql.params, ...prodLocParams];
  const [products] = await db.execute(sql, queryParams);

  await hydrateSmartOrderProducts(products, businessId, { normalizeTopSelling: true, locationId });

  return products;
}

/**
 * GET /api/smart-order/recommended-products
 * Dedicated NEW endpoint specifically for the Smart Ordering Cart.
 * Called only when customer views the cart to display recommended products
 * above the bill breakdown.
 * If disabled (default), returns { success: true, enabled: false, products: [] }.
 * If enabled, returns Top 5 best-selling products from the last 3 days for that business_id.
 */
async function getSmartOrderRecommendedProducts(req, res) {
  try {
    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(rawBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const businessId = String(bizValidation.businessId).trim();
    const { locationId, allowedLocationIds } = await resolveSmartOrderLocation(req, businessId);
    const settingLocId = locationId || (await getDefaultLocationForBusiness(businessId, db))?.id || null;

    // Check setting: smart_order_recommended_products_enabled (default OFF)
    const [settingRows] = settingLocId
      ? await db.execute(
          "SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = 'smart_order_recommended_products_enabled' LIMIT 1",
          [businessId, settingLocId]
        )
      : await db.execute(
          "SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = 'smart_order_recommended_products_enabled' LIMIT 1",
          [businessId]
        );

    const isEnabled = settingRows.length > 0 && (
      settingRows[0].setting_value === '1' ||
      settingRows[0].setting_value === 'true' ||
      settingRows[0].setting_value === 'on'
    );

    // If disabled (default), return enabled: false with empty list
    if (!isEnabled) {
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: settingLocId,
        enabled: false,
        message: 'Recommended products is disabled.',
        products: [],
      });
    }

    // If enabled, calculate top 5 best-selling products from the last 3 days
    const products = await getTopSellingProductsLast3Days(businessId, 5, locationId, allowedLocationIds);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: settingLocId,
      enabled: true,
      count: products.length,
      products,
    });
  } catch (error) {
    console.error('getSmartOrderRecommendedProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve recommended products.',
    });
  }
}

/**
 * GET /api/smart-order/recommended-config
 * Dedicated Admin Panel API to fetch current Recommended Products configuration and live Top 5 preview.
 */
async function getSmartOrderRecommendedConfig(req, res) {
  try {
    const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }
    const businessId = String(rawBiz).trim();
    const { locationId, allowedLocationIds } = await resolveSmartOrderLocation(req, businessId);
    const settingLocId = locationId || (await getDefaultLocationForBusiness(businessId, db))?.id || null;

    const [settingRows] = settingLocId
      ? await db.execute(
          "SELECT setting_value FROM settings WHERE business_id = ? AND location_id = ? AND setting_key = 'smart_order_recommended_products_enabled' LIMIT 1",
          [businessId, settingLocId]
        )
      : await db.execute(
          "SELECT setting_value FROM settings WHERE business_id = ? AND setting_key = 'smart_order_recommended_products_enabled' LIMIT 1",
          [businessId]
        );

    const isEnabled = settingRows.length > 0 && (
      settingRows[0].setting_value === '1' ||
      settingRows[0].setting_value === 'true' ||
      settingRows[0].setting_value === 'on'
    );

    // Fetch live top 5 products from last 3 days for Admin Panel preview
    const topProducts = await getTopSellingProductsLast3Days(businessId, 5, locationId, allowedLocationIds);

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: settingLocId,
      enabled: isEnabled,
      products: topProducts,
    });
  } catch (error) {
    console.error('getSmartOrderRecommendedConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch recommended products configuration.',
    });
  }
}

/**
 * POST /api/smart-order/recommended-config
 * Dedicated Admin Panel API to enable or disable Recommended Products in settings table.
 * Body: { enabled: boolean }
 */
async function saveSmartOrderRecommendedConfig(req, res) {
  try {
    const rawBiz = req.businessId || resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }
    const businessId = String(rawBiz).trim();
    const locCheck = await resolveWriteLocationIds(req, { multi: false, requireActive: false });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }
    const targetLocationId = locCheck.locationIds[0];

    const isEnabled = Boolean(
      req.body.enabled === true ||
      req.body.enabled === 'true' ||
      req.body.enabled === '1' ||
      req.body.enabled === 1 ||
      req.body.enabled === 'on'
    );

    const settingVal = isEnabled ? '1' : '0';

    await db.execute(
      `INSERT INTO settings (business_id, location_id, setting_key, setting_value)
       VALUES (?, ?, 'smart_order_recommended_products_enabled', ?)
       ON DUPLICATE KEY UPDATE setting_value = ?`,
      [businessId, targetLocationId, settingVal, settingVal]
    );

    const topProducts = await getTopSellingProductsLast3Days(businessId, 5, targetLocationId, null);

    return res.status(200).json({
      success: true,
      message: isEnabled
        ? 'Recommended Products enabled successfully.'
        : 'Recommended Products disabled successfully.',
      business_id: businessId,
      location_id: targetLocationId,
      enabled: isEnabled,
      products: topProducts,
    });
  } catch (error) {
    console.error('saveSmartOrderRecommendedConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to save recommended products configuration.',
    });
  }
}

/**
 * GET /api/smart-order/cart-config
 * Dedicated lightweight endpoint bringing ONLY:
 * 1. Round off configuration (round_off_enabled, round_off_type, round_off_value)
 * 2. Available payment methods (filtered for smart ordering / both)
 * 3. Tax configuration (tax_percentage)
 */
async function getSmartOrderCartConfig(req, res) {
  try {
    const rawBiz = resolveBusinessIdFromReq(req);
    if (!rawBiz) {
      return res.status(400).json({
        success: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(rawBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        message: bizValidation.message,
      });
    }
    const businessId = String(bizValidation.businessId).trim();
    const { locationId } = await resolveSmartOrderLocation(req, businessId);
    const resolvedLocId = locationId || (await getDefaultLocationForBusiness(businessId, db))?.id || null;

    const settingSql = resolvedLocId
      ? "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('tax_percentage', 'round_off_enabled', 'round_off_type', 'round_off_value') AND business_id = ? AND location_id = ?"
      : "SELECT setting_key, setting_value FROM settings WHERE setting_key IN ('tax_percentage', 'round_off_enabled', 'round_off_type', 'round_off_value') AND business_id = ?";
    const settingParams = resolvedLocId ? [businessId, resolvedLocId] : [businessId];

    const defPmJoin = !resolvedLocId
      ? buildDefaultOverrideJoinSql('payment_method_locations', 'payment_method_id', 'pm', 'pml_ov', {})
      : null;
    const pmSql = resolvedLocId
      ? `SELECT pm.id, pm.name, pm.code,
                COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
                COALESCE(pml_ov.available_in, 'Both') AS available_in,
                COALESCE(pml_ov.display_order, 0) AS display_order
           FROM payment_methods pm
           LEFT JOIN payment_method_locations pml_ov
             ON pml_ov.payment_method_id = pm.id AND pml_ov.location_id = ?
          WHERE (COALESCE(pml_ov.is_enabled, 1) = 1 OR COALESCE(pml_ov.is_enabled, 1) = '1' OR COALESCE(pml_ov.is_enabled, 1) = true)
            AND (LOWER(COALESCE(pml_ov.available_in, 'Both')) IN ('smart ordering', 'smart_ordering', 'both'))
            AND pm.business_id = ?
            AND (EXISTS (SELECT 1 FROM payment_method_locations pml WHERE pml.payment_method_id = pm.id AND pml.location_id = ?)
                 OR NOT EXISTS (SELECT 1 FROM payment_method_locations pml_any WHERE pml_any.payment_method_id = pm.id))
          ORDER BY COALESCE(pml_ov.display_order, 0) ASC, pm.id ASC`
      : `SELECT pm.id, pm.name, pm.code,
                COALESCE(pml_ov.is_enabled, 1) AS is_enabled,
                COALESCE(pml_ov.available_in, 'Both') AS available_in,
                COALESCE(pml_ov.display_order, 0) AS display_order
           FROM payment_methods pm
           ${defPmJoin.joinSql}
          WHERE (COALESCE(pml_ov.is_enabled, 1) = 1 OR COALESCE(pml_ov.is_enabled, 1) = '1' OR COALESCE(pml_ov.is_enabled, 1) = true)
            AND (LOWER(COALESCE(pml_ov.available_in, 'Both')) IN ('smart ordering', 'smart_ordering', 'both'))
            AND pm.business_id = ?
          ORDER BY COALESCE(pml_ov.display_order, 0) ASC, pm.id ASC`;
    const pmParams = resolvedLocId ? [resolvedLocId, businessId, resolvedLocId] : [...defPmJoin.params, businessId];

    const [
      [settingRows],
      [paymentMethodRows],
    ] = await Promise.all([
      db.execute(settingSql, settingParams),
      db.execute(pmSql, pmParams),
    ]);

    const settingsObj = {};
    settingRows.forEach((row) => {
      settingsObj[row.setting_key] = row.setting_value;
    });

    const parsedTax = parseFloat(settingsObj.tax_percentage);
    const taxPercentage = Number.isFinite(parsedTax) ? parsedTax : 5.0;

    const [bizTaxCfg, productTaxState, smartTaxes, smartTaxGroups] = await Promise.all([
      getBusinessTaxConfig(db, businessId, { locationId: resolvedLocId }),
      getProductTaxFeatureState(db, businessId, resolvedLocId),
      fetchTaxesForBusiness(db, businessId, { activeOnly: true, locationId: resolvedLocId }),
      fetchTaxGroupsForBusiness(db, businessId, { activeOnly: true, locationId: resolvedLocId }),
    ]);
    const taxMode = deriveLocationTaxMode({
      activeTaxGroup: bizTaxCfg.activeTaxGroup,
      activeTaxGroupId: bizTaxCfg.activeTaxGroupId,
      productBasedTaxAllowed: productTaxState.product_based_tax_allowed,
      productBasedTaxEnabled: productTaxState.product_based_tax_enabled,
    });
    const roundOffEnabled = settingsObj.round_off_enabled === 'true' || settingsObj.round_off_enabled === '1';
    const roundOffType = settingsObj.round_off_type || 'Round Up';
    const roundOffVal = parseFloat(settingsObj.round_off_value) || 0.05;

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: resolvedLocId,
      tax_percentage: bizTaxCfg.fallbackTaxPercentage,
      active_tax_group_id: bizTaxCfg.activeTaxGroupId,
      active_tax_group: bizTaxCfg.activeTaxGroup,
      product_based_tax_allowed: productTaxState.product_based_tax_allowed,
      product_based_tax_enabled: productTaxState.product_based_tax_enabled,
      tax_mode: taxMode,
      taxes: smartTaxes,
      tax_groups: smartTaxGroups,
      round_off_enabled: roundOffEnabled,
      round_off_type: roundOffType,
      round_off_value: roundOffVal,
      round_off: {
        enabled: roundOffEnabled,
        type: roundOffType,
        value: roundOffVal,
      },
      payment_methods: paymentMethodRows,
    });
  } catch (error) {
    console.error('getSmartOrderCartConfig error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load cart checkout settings: ' + (error.message || 'Server error'),
    });
  }
}

/**
 * GET /api/smart-order/validate-qr
 * Validates a Dynamic QR token scanned by a Smart Ordering customer.
 * Returns { valid: true } while Active, or { valid: false, expired: true } once expired.
 */
async function validateSmartOrderQr(req, res) {
  try {
    const token =
      req.query.token ||
      req.query.qr_token ||
      req.query.qrToken ||
      req.headers['x-qr-token'] ||
      '';
    const rawTableId =
      req.query.tableId ||
      req.query.table_id ||
      req.query.tid ||
      null;
    const reqBiz = resolveBusinessIdFromReq(req);

    if (!reqBiz) {
      return res.status(400).json({
        success: false,
        valid: false,
        message: 'Business ID is required.',
      });
    }

    const bizValidation = await validateBusinessId(reqBiz);
    if (!bizValidation.valid) {
      return res.status(400).json({
        success: false,
        valid: false,
        message: bizValidation.message,
      });
    }
    const effectiveBiz = String(bizValidation.businessId).trim();

    const rawLoc = extractRawLocationId(req);
    if (isAllLocationsToken(rawLoc)) {
      return res.status(400).json({
        success: false,
        valid: false,
        message: 'Please select a specific business location.',
      });
    }
    const explicitLocId = rawLoc !== null
      ? (req.locationScope === 'single' && req.locationId ? Number(req.locationId) : rawLoc)
      : null;

    const validation = await validateDynamicQrToken({
      token,
      businessId: effectiveBiz,
      tableId: rawTableId,
      locationId: explicitLocId,
    });

    if (!validation.valid) {
      return res.status(validation.statusCode || 403).json({
        success: false,
        valid: false,
        expired: Boolean(validation.expired),
        code: validation.code || 'QR_TOKEN_EXPIRED',
        message: validation.message,
      });
    }

    const { tokenRow, table } = validation;
    return res.status(200).json({
      success: true,
      valid: true,
      expired: false,
      is_dynamic: true,
      token: tokenRow.token,
      business_id: tokenRow.business_id,
      location_id: table.location_id || tokenRow.location_id || null,
      table_id: table.id,
      table_name: table.table_name,
      floor_name: table.floor_name,
      table_status: table.status,
      order_id: tokenRow.order_id,
    });
  } catch (error) {
    console.error('validateSmartOrderQr error:', error);
    return res.status(500).json({
      success: false,
      valid: false,
      message: 'Failed to validate QR code.',
    });
  }
}

module.exports = {
  getSmartOrderProducts,
  searchSmartOrderProducts,
  getSmartOrderQR,
  validateSmartOrderQr,
  getSmartOrderCartConfig,
  getSmartOrderRecommendedProducts,
  getSmartOrderRecommendedConfig,
  saveSmartOrderRecommendedConfig,
  getTopSellingProductsLast3Days,
};
