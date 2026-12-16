const db = require('../config/db');
const { emitToBusiness } = require('../socket');
const {
  parseTerminalId,
  resolveLocationForTerminal,
  markProductUpdatedForAllTerminals,
  markEntitiesUpdatedForAllTerminals,
  getPendingSyncForTerminal,
  getPendingDeltaForTerminal,
  acknowledgeTerminalSync,
} = require('../utils/productSyncTracker');
const {
  parseServingScheduleInput,
  formatProductServingSchedule,
} = require('../utils/servingScheduleHelper');
const {
  fetchModifiersForBusiness,
  fetchModifierSetsForBusiness,
  attachModifierSetsToFormattedProducts,
  getParentComboProductIdsForChildIds,
  syncLegacyModifiersToProductSet,
} = require('../utils/modifierHelper');
const {
  PRODUCT_OVERRIDE_COLS,
  buildDefaultOverrideJoinSql,
  buildEffectiveProductSelectSql,
  validateLocationIdsForBusiness,
  resolveWriteLocationIds,
  buildLocationFilterSql,
  buildJunctionLocationFilterSql,
  hydrateLocationsMap,
  hydrateLocationOverridesMap,
  syncEntityLocations,
  upsertEntityLocationOverrides,
  applyLocationScopedEdit,
  parseNewLocationAssignments,
  resolveTargetLocationIdFromReq,
  getEntityLocationIds,
  parseLocationIds,
  getDefaultLocationForBusiness,
} = require('../utils/locationValidator');
const {
  formatProductTaxFields,
  parseAndValidateProductTaxInput,
} = require('../utils/taxHelper');
const stockService = require('../services/stockService');
const {
  assertUniqueProductAndVariationCodes,
  saveProductVariationsTransactional,
  attachVariationsToProducts,
  findVariationByScanCode,
  normalizeStockStatus: normalizeVarStockStatus,
  parseBoolFlag: parseVarBoolFlag,
} = require('../utils/variationHelper');
const {
  generateTemplateWorkbookBuffer,
  generateFailedRowsWorkbookBuffer,
  parseExcelBufferToRawRows,
  validateExcelRowsForBusiness,
  importValidatedExcelRows,
  toPublicPreviewRow,
} = require('../services/productExcelService');

/**
 * Extracts the originating POS terminal ID from request headers/body/query.
 * Returns null when the change originates from the Admin Panel web portal.
 */
function resolveOriginTerminalId(req) {
  return parseTerminalId(
    req?.headers?.['x-terminal-id'] ?? req?.body?.terminal_id ?? req?.query?.terminal_id
  );
}

/**
 * Extracts an explicit business_id from query, headers, JWT user, or request body.
 * Returns null when absent so functions can validate or resolve appropriately.
 */
function resolveExplicitBusinessId(req) {
  if (req.businessId) return String(req.businessId).trim();
  if (req.query && req.query.business_id) return String(req.query.business_id).trim();
  if (req.headers && req.headers['x-business-id']) return String(req.headers['x-business-id']).trim();
  if (req.user && req.user.business_id) return String(req.user.business_id).trim();
  if (req.body && req.body.business_id) return String(req.body.business_id).trim();
  return null;
}

// ─────────────────────────────────────────
// ENSURE TABLES & COLUMNS EXIST
// ─────────────────────────────────────────
async function ensureTablesExist() {
  try {
    const [bizCols] = await db.execute("SHOW COLUMNS FROM products LIKE 'business_id'");
    if (bizCols.length === 0) {
      const [bizRows] = await db.execute(
        "SELECT business_id FROM terminals WHERE business_id IS NOT NULL AND business_id != '' LIMIT 1"
      );
      const fallbackBiz = (bizRows.length > 0 && bizRows[0].business_id)
        ? String(bizRows[0].business_id).trim()
        : null;
      if (fallbackBiz) {
        await db.execute(`ALTER TABLE products ADD COLUMN business_id VARCHAR(50) NOT NULL DEFAULT '${fallbackBiz}' AFTER id`);
      } else {
        await db.execute('ALTER TABLE products ADD COLUMN business_id VARCHAR(50) NOT NULL AFTER id');
      }
    }
    await ensureIndex('idx_products_business_id', 'CREATE INDEX idx_products_business_id ON products (business_id)');

    const [cols] = await db.execute("SHOW COLUMNS FROM products LIKE 'product_type'");
    if (cols.length === 0) {
      await db.execute("ALTER TABLE products ADD COLUMN product_type ENUM('normal', 'modifier', 'combo') NOT NULL DEFAULT 'normal'");
    }

    // Retained for products that carry a manufacturer's number and no SKU of
    // their own. The SKU is what a scan resolves against now, so nothing writes
    // this any more — but a value already stored here must keep scanning, which
    // is why the column and its index stay.
    const [barcodeCols] = await db.execute("SHOW COLUMNS FROM products LIKE 'barcode'");
    if (barcodeCols.length === 0) {
      await db.execute('ALTER TABLE products ADD COLUMN barcode VARCHAR(64) NULL AFTER sku');
    }

    // Indexed because scanning is on the critical path of a sale: the lookup
    // runs between the item leaving the cashier's hand and reaching the bag, and
    // a full table scan of the catalogue is visible at that speed.
    await ensureIndex('idx_products_barcode', 'CREATE UNIQUE INDEX idx_products_barcode ON products (barcode)');
    await ensureSkuIndex();

    await db.execute(`
      CREATE TABLE IF NOT EXISTS combo_items (
        id INT AUTO_INCREMENT PRIMARY KEY,
        combo_id INT NOT NULL,
        item_product_id INT NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (combo_id) REFERENCES products(id) ON DELETE CASCADE,
        FOREIGN KEY (item_product_id) REFERENCES products(id) ON DELETE CASCADE
      )
    `);
  } catch (err) {
    console.error('Error ensuring product tables exist:', err);
  }
}

/**
 * Creates an index only when it is missing.
 *
 * `CREATE INDEX IF NOT EXISTS` is MariaDB-only, so existence is checked through
 * SHOW INDEX instead — that works on both engines. A failure here is logged and
 * swallowed: an unindexed catalogue still answers scans, just slower, and that
 * is not a reason to take the products API down at boot.
 *
 * A unique index is the one that can genuinely fail, on a database that already
 * holds two products sharing the value. The message below is what tells the
 * operator to go and fix the duplicate.
 */
async function ensureIndex(indexName, createSql) {
  try {
    const [rows] = await db.execute('SHOW INDEX FROM products WHERE Key_name = ?', [indexName]);
    if (rows.length > 0) return;
    await db.execute(createSql);
  } catch (err) {
    console.error(`Could not create index ${indexName}:`, err.message);
  }
}

/**
 * Makes the SKU index unique, or leaves a plain one in place if it cannot be.
 *
 * The SKU is the barcode now, so a scan resolves against it and two products
 * sharing one would make the answer depend on row order — the database should
 * refuse to hold that. It cannot be assumed though: this column has been
 * free-form until now, and an existing catalogue may well have duplicates
 * already. Rather than fail the boot or leave the lookup unindexed, a duplicate
 * downgrades to a plain index and logs loudly. New saves are still rejected by
 * the application-level check in addProduct/updateProduct either way, so the
 * duplicates stop growing while somebody cleans up the ones already there.
 */
async function ensureSkuIndex() {
  const UNIQUE = 'uniq_products_sku';
  const PLAIN = 'idx_products_sku';

  try {
    const [existing] = await db.execute(
      'SHOW INDEX FROM products WHERE Key_name = ?',
      [UNIQUE]
    );
    if (existing.length > 0) return;

    const [dupes] = await db.execute(
      `SELECT sku, COUNT(*) AS n
         FROM products
        WHERE sku IS NOT NULL AND sku <> ''
        GROUP BY sku
       HAVING n > 1`
    );

    if (dupes.length > 0) {
      console.error(
        `Cannot make SKUs unique: ${dupes.length} SKU(s) are used by more than ` +
        `one product (${dupes.map((d) => d.sku).slice(0, 5).join(', ')}). ` +
        'Scanning one of those will resolve to whichever row the database ' +
        'returns first. Give each product its own SKU to fix this.'
      );
      await ensureIndex(PLAIN, `CREATE INDEX ${PLAIN} ON products (sku)`);
      return;
    }

    // The plain index would make the unique one redundant, and MySQL keeps
    // both. Dropped first so the table ends up with exactly one SKU index.
    const [plain] = await db.execute(
      'SHOW INDEX FROM products WHERE Key_name = ?',
      [PLAIN]
    );
    if (plain.length > 0) {
      await db.execute(`DROP INDEX ${PLAIN} ON products`);
    }

    // NULLs are exempt from a MySQL unique index, so any number of products
    // may have no SKU at all — which is ordinary for a restaurant's own dishes.
    await db.execute(`CREATE UNIQUE INDEX ${UNIQUE} ON products (sku)`);
  } catch (err) {
    console.error('Could not set up the SKU index:', err.message);
  }
}

ensureTablesExist();

// ─────────────────────────────────────────
// HELPER FUNCTIONS FOR MODIFIERS & COMBOS
// ─────────────────────────────────────────
async function getComboItemsForProduct(comboId, locationId = null) {
  const locIdNum = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;
  const ovJoin = locIdNum
    ? {
        joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
        params: [locIdNum],
      }
    : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', {});
  const [rows] = await db.execute(
    `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
       FROM combo_items ci
       JOIN products p ON ci.item_product_id = p.id
       ${ovJoin.joinSql}
       LEFT JOIN categories c ON p.category_id = c.id
      WHERE ci.combo_id = ?
      ORDER BY p.id ASC`,
    [...ovJoin.params, comboId]
  );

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
}

/** The two availability values a product can hold. */
const STOCK_STATUSES = ['InStock', 'OutOfStock'];

/**
 * Normalise an incoming availability value.
 *
 * Anything unrecognised falls back to In Stock: a typo must not silently take
 * a dish off the menu, which is the failure that actually costs money.
 */
function normalizeStockStatus(value, fallback = 'InStock') {
  if (value === undefined || value === null) return fallback;
  return STOCK_STATUSES.includes(value) ? value : fallback;
}

/**
 * Normalises a scannable code — a SKU or a legacy barcode — for storage and
 * for lookup.
 *
 * Empty becomes NULL rather than '': both columns carry a unique index, and a
 * second product saved with a blank code would otherwise collide with the
 * first. NULLs are exempt from that index, so "no SKU" stays repeatable across
 * as many products as need it.
 *
 * The same function is used on the scan path, so a stored code and a scanned
 * one are compared in the same shape — a trailing space from either side would
 * otherwise turn a match into "Product Not Found".
 */
function normalizeCode(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Rejects a SKU already in use by another product.
 *
 * The SKU is the barcode now, so it has to identify exactly one product —
 * a duplicate would make a scan resolve to whichever row came back first,
 * which is a wrong item rung up at the till. Checked here as well as by the
 * unique index because the index cannot always be created (see ensureSkuIndex)
 * and because this is the layer that can name the clashing product.
 *
 * Returns an error message, or null when the SKU is free.
 */
async function skuConflict(sku, excludeId = null, businessId = null) {
  if (sku === null) return null;

  let sql = 'SELECT id, name FROM products WHERE sku = ?';
  const params = [sku];
  if (businessId) {
    sql += ' AND business_id = ?';
    params.push(businessId);
  }
  if (excludeId !== null) {
    sql += ' AND id <> ?';
    params.push(excludeId);
  }
  sql += ' LIMIT 1';
  const [clash] = await db.execute(sql, params);

  if (clash.length > 0) {
    return `SKU "${sku}" is already used by "${clash[0].name}". Each product needs its own SKU — it is the value the barcode carries.`;
  }

  if (businessId) {
    const varCheck = await assertUniqueProductAndVariationCodes(db, businessId, {
      sku,
      excludeProductId: excludeId,
    });
    if (!varCheck.ok) return varCheck.message;
  }

  return null;
}

async function seedVariationLocationsForNewBranches(
  businessId,
  productId,
  newLocationIds = [],
  sourceLocationId = null,
  customMapByLoc = new Map(),
  actorUserId = null
) {
  const cleanLocIds = Array.from(new Set((newLocationIds || []).map(Number).filter((n) => n > 0)));
  if (cleanLocIds.length === 0) return;

  const [varRows] = await db.execute(
    'SELECT id, combination_label FROM product_variations WHERE product_id = ? AND business_id = ? AND is_deleted = 0',
    [productId, businessId]
  );
  if (varRows.length === 0) return;

  const srcMap = new Map();
  let refLocId = sourceLocationId ? Number(sourceLocationId) : null;
  if (!refLocId) {
    const [anyLoc] = await db.execute(
      'SELECT location_id FROM product_variation_locations WHERE product_id = ? AND business_id = ? ORDER BY location_id ASC LIMIT 1',
      [productId, businessId]
    );
    if (anyLoc.length > 0) refLocId = Number(anyLoc[0].location_id);
  }
  if (refLocId) {
    const [srcRows] = await db.execute(
      `SELECT pvl.variation_id, pvl.price, COALESCE(st.stock, 0) AS stock,
              pvl.track_stock, pvl.stock_status, pvl.status
       FROM product_variation_locations pvl
       LEFT JOIN stocks st
         ON st.business_id = pvl.business_id
        AND st.location_id = pvl.location_id
        AND st.product_id = pvl.product_id
        AND st.variation_scope_id = pvl.variation_id
       WHERE pvl.product_id = ? AND pvl.location_id = ?`,
      [productId, refLocId]
    );
    for (const r of srcRows) srcMap.set(Number(r.variation_id), r);
  }

  for (const locId of cleanLocIds) {
    const ovMap = customMapByLoc.get(locId) || new Map();
    for (const v of varRows) {
      const vId = Number(v.id);
      const src = srcMap.get(vId) || {};
      const custom = ovMap.get(vId) || null;
      const track = custom && custom.track_stock !== undefined
        ? parseVarBoolFlag(custom.track_stock, false)
        : Boolean(src.track_stock);
      const hasExplicitStock =
        custom && custom.stock !== undefined && custom.stock !== null && String(custom.stock).trim() !== '';
      const stock = track
        ? Math.max(0, parseInt(hasExplicitStock ? custom.stock : (src.stock ?? 0), 10) || 0)
        : 0;
      const price = Math.max(0, parseFloat(custom && custom.price !== undefined ? custom.price : (src.price ?? 0)) || 0);
      const stockStatus = normalizeVarStockStatus(
        custom && custom.stock_status !== undefined ? custom.stock_status : src.stock_status,
        track,
        stock
      );
      const status =
        String((custom && custom.status !== undefined ? custom.status : src.status) || 'Active').trim() === 'Inactive'
          ? 'Inactive'
          : 'Active';

      await db.execute(
        `INSERT INTO product_variation_locations
           (business_id, product_id, variation_id, location_id, price, track_stock, stock_status, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           price = VALUES(price), track_stock = VALUES(track_stock),
           stock_status = VALUES(stock_status), status = VALUES(status), updated_at = NOW()`,
        [businessId, productId, vId, locId, price, track ? 1 : 0, stockStatus, status]
      );

      if (track && stock > 0) {
        await db.execute(
          `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
          [businessId, locId, productId, vId, stock]
        );
        try {
          await db.execute(
            `INSERT INTO stock_movements
               (business_id, location_id, product_id, variation_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
             VALUES (?, ?, ?, ?, ?, 'Initial', ?, 0, ?, ?)`,
            [businessId, locId, productId, vId, actorUserId || null, stock, stock, `Initial variation stock on branch assign (${v.combination_label})`]
          );
        } catch (_) {}
      }
    }
  }
}

async function applyVariationLocationOverridesForBranch(
  businessId,
  productId,
  locationId,
  variationLocations = [],
  { actorUserId = null, terminalId = null } = {}
) {
  if (!locationId || !Array.isArray(variationLocations) || variationLocations.length === 0) return;
  for (const row of variationLocations) {
    const varId = parseInt(row?.variation_id ?? row?.id, 10);
    if (!Number.isFinite(varId) || varId <= 0) continue;

    const [pvCheck] = await db.execute(
      'SELECT id, combination_label FROM product_variations WHERE id = ? AND product_id = ? AND business_id = ? AND is_deleted = 0 LIMIT 1',
      [varId, productId, businessId]
    );
    if (pvCheck.length === 0) continue;
    const comboLabel = pvCheck[0].combination_label;

    const [curRows] = await db.execute(
      `SELECT pvl.id, pvl.price, COALESCE(st.stock, 0) AS stock,
              pvl.track_stock, pvl.stock_status, pvl.status
       FROM product_variation_locations pvl
       LEFT JOIN stocks st
         ON st.business_id = pvl.business_id
        AND st.location_id = pvl.location_id
        AND st.product_id = pvl.product_id
        AND st.variation_scope_id = pvl.variation_id
       WHERE pvl.variation_id = ? AND pvl.location_id = ? LIMIT 1`,
      [varId, locationId]
    );
    const cur = curRows[0] || {};
    const price = row.price !== undefined ? Math.max(0, parseFloat(row.price) || 0) : (parseFloat(cur.price) || 0);
    const track = row.track_stock !== undefined ? parseVarBoolFlag(row.track_stock, false) : Boolean(cur.track_stock);
    const hasExplicitStock =
      row.stock !== undefined && row.stock !== null && String(row.stock).trim() !== '';
    const stock = track
      ? Math.max(0, parseInt(hasExplicitStock ? row.stock : (cur.stock ?? 0), 10) || 0)
      : 0;
    const stockStatus = normalizeVarStockStatus(row.stock_status ?? cur.stock_status, track, stock);
    const status = String(row.status ?? cur.status ?? 'Active').trim() === 'Inactive' ? 'Inactive' : 'Active';
    const prevStock = parseInt(cur.stock, 10) || 0;

    if (cur.id) {
      await db.execute(
        `UPDATE product_variation_locations
         SET price = ?, track_stock = ?, stock_status = ?, status = ?, updated_at = NOW()
         WHERE id = ?`,
        [price, track ? 1 : 0, stockStatus, status, cur.id]
      );
    } else {
      await db.execute(
        `INSERT INTO product_variation_locations
           (business_id, product_id, variation_id, location_id, price, track_stock, stock_status, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [businessId, productId, varId, locationId, price, track ? 1 : 0, stockStatus, status]
      );
    }

    if (track && hasExplicitStock) {
      await db.execute(
        `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
        [businessId, locationId, productId, varId, stock]
      );
      if (stock !== prevStock) {
        try {
          await db.execute(
            `INSERT INTO stock_movements
               (business_id, location_id, product_id, variation_id, terminal_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
             VALUES (?, ?, ?, ?, ?, ?, 'Adjustment', ?, ?, ?, ?)`,
            [businessId, locationId, productId, varId, terminalId || null, actorUserId || null, stock - prevStock, prevStock, stock, `Variation stock edit (${comboLabel})`]
          );
        } catch (_) {}
      }
    }
  }
}

/**
 * Normalises an image URL. Local uploads containing /uploads/ are stored as clean
 * relative paths (/uploads/product-xxx.ext) so they resolve seamlessly across
 * all network interfaces, ports, tunnels, and mobile clients.
 */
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

function parseLabelPrinterEnabled(val) {
  if (val === true || val === 1 || val === '1') return true;
  if (typeof val === 'string') {
    const norm = val.trim().toLowerCase();
    return norm === 'true' || norm === '1' || norm === 'enable' || norm === 'enabled';
  }
  return false;
}

async function formatProduct(p, options = {}) {
  if (!p) return null;
  const product = { ...p, ...formatProductServingSchedule(p) };
  product.business_id = p.business_id ? String(p.business_id).trim() : null;
  product.location_id = null;
  product.price = parseFloat(product.price) || 0.0;
  product.product_type = product.product_type || 'normal';
  product.track_stock = Boolean(product.track_stock);
  product.label_printer_enabled = Boolean(product.label_printer_enabled);
  Object.assign(product, formatProductTaxFields(product));
  product.stock = product.track_stock ? (parseInt(product.stock, 10) || 0) : null;
  // Rows written before this column existed read as null; the menu treats a
  // product as sellable unless it has been marked otherwise.
  product.stock_status = normalizeStockStatus(product.stock_status);
  product.image_url = normalizeImageUrl(product.image_url);

  if (options.locationsMap instanceof Map) {
    const locs = options.locationsMap.get(Number(product.id)) || [];
    product.locations = locs;
    product.location_ids = locs.map((l) => l.id);
    if (locs[0]) product.location_id = locs[0].id;
  } else if (!options.skipLocations) {
    const locMap = await hydrateLocationsMap('product_locations', 'product_id', [product.id]);
    const locs = locMap.get(Number(product.id)) || [];
    product.locations = locs;
    product.location_ids = locs.map((l) => l.id);
    if (locs[0]) product.location_id = locs[0].id;
  }

  if (options.overridesMap instanceof Map) {
    product.location_overrides = options.overridesMap.get(Number(product.id)) || [];
  } else if (!options.skipLocations) {
    const ovMap = await hydrateLocationOverridesMap(
      'product_locations',
      'product_id',
      [product.id],
      PRODUCT_OVERRIDE_COLS
    );
    product.location_overrides = ovMap.get(Number(product.id)) || [];
  }

  if (options.locationId) {
    product.location_id = Number(options.locationId);
  }

  product.modifiers = [];

  if (product.product_type === 'combo') {
    product.combo_items = await getComboItemsForProduct(product.id, options.locationId || null);
  } else {
    product.combo_items = [];
  }

  product.modifier_sets = [];
  if (!options.skipModifierSets) {
    await attachModifierSetsToFormattedProducts(db, product.business_id, [product], {
      locationId: options.locationId || null,
    });
  }

  product.has_variations = Boolean(product.has_variations);
  product.variations = Array.isArray(product.variations) ? product.variations : [];
  product.variation_attributes = Array.isArray(product.variation_attributes) ? product.variation_attributes : [];
  if (!options.skipVariations) {
    await attachVariationsToProducts(db, product.business_id, [product], {
      locationId: options.locationId || null,
      includeLocationOverrides: Boolean(options.includeVariationOverrides),
    });
  }

  return product;
}

/**
 * Shared product creation pipeline used by both single add and bulk import.
 */
async function createProductForBusiness({
  businessId,
  payload = {},
  userId = null,
  originTerminalId = null,
  defaultLocationIds = null,
  user = null,
}) {
  const {
    name,
    subtitle,
    category_id,
    sku,
    barcode,
    brand,
    price,
    stock = 0,
    track_stock = false,
    label_printer_enabled = false,
    status = 'Active',
    stock_status,
    image_url,
    product_type = 'normal',
    modifiers = [],
    combo_item_ids = [],
  } = payload;

  if (!name || String(name).trim() === '') {
    return { ok: false, statusCode: 400, message: 'Product name is required.' };
  }

  if (price === undefined || price === null || isNaN(parseFloat(price))) {
    return { ok: false, statusCode: 400, message: 'Valid price is required.' };
  }

  const schedRes = parseServingScheduleInput(payload);
  if (!schedRes.ok) {
    return { ok: false, statusCode: 400, message: schedRes.message };
  }
  const schedule = schedRes.schedule;

  const validProductType = ['normal', 'modifier', 'combo'].includes(product_type)
    ? product_type
    : 'normal';

  const trimmedName = String(name).trim();
  const trimmedSubtitle = subtitle ? String(subtitle).trim() : null;
  const trimmedSku = normalizeCode(sku);
  const normalizedBarcode = normalizeCode(barcode);
  const trimmedBrand = brand ? String(brand).trim() : null;
  const trimmedImageUrl = normalizeImageUrl(image_url);
  const productPrice = parseFloat(price);

  const hasExplicitStock =
    Object.prototype.hasOwnProperty.call(payload, 'stock') &&
    payload.stock !== undefined &&
    payload.stock !== null &&
    String(payload.stock).trim() !== '';
  const trackStockBool = track_stock === true || track_stock === 1 || track_stock === '1' || track_stock === 'true';
  const trackStockVal = trackStockBool ? 1 : 0;
  const labelPrinterVal = parseLabelPrinterEnabled(label_printer_enabled) ? 1 : 0;
  const productStock = trackStockBool && hasExplicitStock ? Math.max(0, parseInt(stock, 10) || 0) : 0;
  const productStockStatus = trackStockBool
    ? (hasExplicitStock && productStock > 0 ? (stock_status ? normalizeStockStatus(stock_status) : 'InStock') : 'OutOfStock')
    : normalizeStockStatus(stock_status, 'InStock');

  const productStatus = status === 'Inactive' ? 'Inactive' : 'Active';
  const catId = category_id ? parseInt(category_id, 10) : null;

  const conflict = await skuConflict(trimmedSku, null, businessId);
  if (conflict) {
    return { ok: false, statusCode: 409, message: conflict };
  }

  if (normalizedBarcode !== null) {
    const bCodeCheck = await assertUniqueProductAndVariationCodes(db, businessId, {
      barcode: normalizedBarcode,
    });
    if (!bCodeCheck.ok) {
      return { ok: false, statusCode: 409, message: bCodeCheck.message };
    }
  }

  const incomingVariations = Array.isArray(payload.variations) && validProductType !== 'combo'
    ? payload.variations
    : [];
  const incomingVarAttributes = Array.isArray(payload.variation_attributes) ? payload.variation_attributes : [];
  const createWithVariations = incomingVariations.length > 0;
  if (createWithVariations) {
    const batchSkus = new Set(trimmedSku ? [trimmedSku.toLowerCase()] : []);
    const batchBarcodes = new Set(normalizedBarcode ? [normalizedBarcode.toLowerCase()] : []);
    for (const v of incomingVariations) {
      const vc = await assertUniqueProductAndVariationCodes(db, businessId, {
        sku: v?.sku,
        barcode: v?.barcode,
        batchSkus,
        batchBarcodes,
      });
      if (!vc.ok) {
        return { ok: false, statusCode: vc.status || 409, message: vc.message };
      }
    }
  }

  let targetLocIds = parseLocationIds(payload.location_ids);
  if (targetLocIds.length === 0 && payload.location_id !== undefined && payload.location_id !== null && String(payload.location_id).trim() !== '') {
    targetLocIds = parseLocationIds([payload.location_id]);
  }
  if (targetLocIds.length === 0) {
    targetLocIds = parseLocationIds(defaultLocationIds);
  }
  if (targetLocIds.length === 0) {
    const defLoc = await getDefaultLocationForBusiness(businessId, db);
    if (defLoc) targetLocIds = [Number(defLoc.id)];
  }
  const locValidation = await validateLocationIdsForBusiness(businessId, targetLocIds, {
    requireActive: true,
    user,
  });
  if (!locValidation.valid) {
    return {
      ok: false,
      statusCode: locValidation.statusCode || 400,
      message: locValidation.message,
    };
  }
  const assignedLocationIds = locValidation.locationIds;

  const prodTaxRes = await parseAndValidateProductTaxInput(payload || {}, {}, {
    businessId,
    locationId: assignedLocationIds[0] || null,
    enforceModuleAllowed: true,
  });
  if (!prodTaxRes.ok) {
    return {
      ok: false,
      statusCode: prodTaxRes.statusCode || 400,
      message: prodTaxRes.message,
    };
  }

  const [result] = await db.execute(
    `INSERT INTO products
      (business_id, name, subtitle, category_id, sku, barcode, brand, image_url, product_type, has_variations)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      businessId,
      trimmedName,
      trimmedSubtitle,
      catId,
      trimmedSku,
      normalizedBarcode,
      trimmedBrand,
      trimmedImageUrl,
      validProductType,
      createWithVariations ? 1 : 0,
    ]
  );

  const productId = result.insertId;
  const bId = businessId;
  const initialOverrideValues = {
    price: productPrice,
    track_stock: trackStockVal,
    label_printer_enabled: labelPrinterVal,
    stock_status: productStockStatus,
    status: productStatus,
    serving_start_date: schedule.serving_start_date,
    serving_end_date: schedule.serving_end_date,
    serving_start_time: schedule.serving_start_time,
    serving_end_time: schedule.serving_end_time,
    serving_days: schedule.serving_days,
    serving_sequence: schedule.serving_sequence,
    ...prodTaxRes.values,
  };
  await upsertEntityLocationOverrides(
    db,
    'product_locations',
    'product_id',
    bId,
    productId,
    assignedLocationIds.map((lid) => ({ location_id: lid, values: initialOverrideValues })),
    PRODUCT_OVERRIDE_COLS
  );

  if (!createWithVariations && trackStockBool && hasExplicitStock) {
    for (const lid of assignedLocationIds) {
      try {
        await db.execute(
          `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
           VALUES (?, ?, ?, NULL, ?)
           ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
          [bId, lid, productId, productStock]
        );
        if (productStock > 0) {
          await db.execute(
            `INSERT INTO stock_movements (business_id, location_id, product_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
             VALUES (?, ?, ?, ?, 'Initial', ?, 0, ?, 'Product created')`,
            [bId, lid, productId, userId || null, productStock, productStock]
          );
        }
      } catch (smErr) {
        console.error('Failed to seed stocks on addProduct:', smErr.message);
      }
    }
  }

  if (validProductType === 'modifier' && Array.isArray(modifiers) && modifiers.length > 0) {
    await syncLegacyModifiersToProductSet(db, bId, productId, trimmedName, modifiers, {
      locationIds: assignedLocationIds,
    });
  }

  if (validProductType === 'combo' && Array.isArray(combo_item_ids) && combo_item_ids.length > 0) {
    for (const itemId of combo_item_ids) {
      const itemInt = parseInt(itemId, 10);
      if (!isNaN(itemInt)) {
        await db.execute(
          'INSERT INTO combo_items (combo_id, item_product_id) VALUES (?, ?)',
          [productId, itemInt]
        );
      }
    }
  }

  if (createWithVariations) {
    const vConn = await db.getConnection();
    try {
      await vConn.beginTransaction();
      await saveProductVariationsTransactional(vConn, {
        businessId: bId,
        productId,
        targetLocationIds: assignedLocationIds,
        attributes: incomingVarAttributes,
        variations: incomingVariations,
        replaceAll: true,
        actorUserId: userId,
        terminalId: originTerminalId,
        preserveOtherLocations: false,
      });
      await vConn.commit();
    } catch (vErr) {
      try { await vConn.rollback(); } catch (_) {}
      throw vErr;
    } finally {
      vConn.release();
    }
  }

  const [newProd] = await db.execute(
    `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
       FROM products p
       LEFT JOIN categories c ON p.category_id = c.id
       LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
      WHERE p.id = ?`,
    [assignedLocationIds[0], productId]
  );

  const formattedProduct = await formatProduct(newProd[0], { includeVariationOverrides: true });
  const syncTrack = await markProductUpdatedForAllTerminals(
    productId,
    businessId,
    'created',
    { excludeTerminalId: originTerminalId, locationIds: assignedLocationIds }
  );
  const effectiveBizId = syncTrack.businessId || businessId;

  try {
    if (assignedLocationIds.length > 0) {
      emitToBusiness(effectiveBizId, 'product.created', {
        ...formattedProduct,
        business_id: effectiveBizId,
        location_id: assignedLocationIds[0],
        location_ids: assignedLocationIds,
        ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
      });
      if (formattedProduct.track_stock) {
        emitToBusiness(effectiveBizId, 'stock.updated', {
          business_id: effectiveBizId,
          location_id: assignedLocationIds[0],
          location_ids: assignedLocationIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
          updates: [{
            product_id: formattedProduct.id,
            stock: formattedProduct.stock,
            track_stock: true,
            stock_status: formattedProduct.stock_status,
          }],
        });
      }
    } else {
      console.warn(`[Products] Skipping product.created socket emit for product ${formattedProduct?.id}: no assigned locations.`);
    }
  } catch (_) { }

  return { ok: true, statusCode: 201, product: formattedProduct };
}

// ─────────────────────────────────────────
// POST /api/products - Add Product
// ─────────────────────────────────────────
async function addProduct(req, res) {
  try {
    const businessId = resolveExplicitBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to create a product.',
      });
    }

    const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: true });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }

    const originTerminalId = resolveOriginTerminalId(req);
    const created = await createProductForBusiness({
      businessId,
      payload: req.body || {},
      userId: req.user?.id || null,
      originTerminalId,
      defaultLocationIds: locCheck.locationIds,
      user: req.user || null,
    });

    if (!created.ok) {
      return res.status(created.statusCode || 400).json({
        success: false,
        message: created.message,
      });
    }

    return res.status(201).json({
      success: true,
      message: 'Product created successfully.',
      product: created.product,
    });
  } catch (error) {
    console.error('addProduct error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// POST /api/products/bulk - Bulk Add Products
// ─────────────────────────────────────────
async function bulkAddProducts(req, res) {
  try {
    const businessId = resolveExplicitBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required for bulk product creation.',
      });
    }

    const items = Array.isArray(req.body?.products) ? req.body.products : null;
    if (!items || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'products array with at least one item is required.',
      });
    }

    const batchLocCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: true });
    if (!batchLocCheck.valid) {
      return res.status(batchLocCheck.statusCode || 400).json({
        success: false,
        message: batchLocCheck.message,
      });
    }

    const originTerminalId = resolveOriginTerminalId(req);
    const createdProducts = [];
    const failed = [];
    const results = [];

    for (let i = 0; i < items.length; i++) {
      const outcome = await createProductForBusiness({
        businessId,
        payload: items[i] || {},
        userId: req.user?.id || null,
        originTerminalId,
        defaultLocationIds: batchLocCheck.locationIds,
        user: req.user || null,
      });
      if (outcome.ok) {
        createdProducts.push(outcome.product);
        results.push({ index: i, success: true, product: outcome.product });
      } else {
        failed.push({ index: i, message: outcome.message, statusCode: outcome.statusCode || 400 });
        results.push({ index: i, success: false, message: outcome.message });
      }
    }

    if (createdProducts.length === 0) {
      return res.status(failed[0]?.statusCode || 400).json({
        success: false,
        message: failed[0]?.message || 'All bulk product entries failed validation.',
        created_count: 0,
        failed_count: failed.length,
        products: [],
        errors: failed,
        results,
      });
    }

    return res.status(failed.length === 0 ? 201 : 200).json({
      success: true,
      partial: failed.length > 0,
      message: failed.length === 0
        ? `${createdProducts.length} products created successfully.`
        : `${createdProducts.length} products created, ${failed.length} failed.`,
      created_count: createdProducts.length,
      failed_count: failed.length,
      products: createdProducts,
      errors: failed,
      results,
    });
  } catch (error) {
    console.error('bulkAddProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/products - Get Products
// ─────────────────────────────────────────
async function getProducts(req, res) {
  try {
    const businessId = resolveExplicitBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required to fetch products.',
      });
    }

    const { page = 1, limit = 20, search = '', status = '', category_id = '', product_type = '', product_type_not = '', updated_since = '', all = 'false' } = req.query;
    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const catLocFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);

    const ovJoin = singleLocId
      ? {
          joinSql: 'INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [singleLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);

    if (all === 'true') {
      const allWhere = singleLocId ? 'p.business_id = ?' : `p.business_id = ? AND ${prodLocFilter.clause}`;
      const allParams = singleLocId
        ? [...ovJoin.params, businessId]
        : [...ovJoin.params, businessId, ...prodLocFilter.params];
      const allSelect = `p.id, p.business_id, p.name, COALESCE(pl_ov.price, 0.00) AS price, p.sku, p.category_id,
           COALESCE(pl_ov.status, 'Active') AS status, p.product_type, p.image_url,
           COALESCE(pl_ov.label_printer_enabled, 0) AS label_printer_enabled,
           COALESCE(pl_ov.product_tax_enabled, 0) AS product_tax_enabled,
           pl_ov.product_tax_type AS product_tax_type,
           pl_ov.product_tax_id AS product_tax_id,
           pl_ov.product_tax_group_id AS product_tax_group_id,
           pl_ov.product_tax_name AS product_tax_name,
           pl_ov.product_tax_percentage AS product_tax_percentage,
           pl_ov.serving_start_date AS serving_start_date,
           pl_ov.serving_end_date AS serving_end_date,
           pl_ov.serving_start_time AS serving_start_time,
           pl_ov.serving_end_time AS serving_end_time,
           pl_ov.serving_days AS serving_days,
           pl_ov.serving_sequence AS serving_sequence,
           c.name AS category_name`;
      const [rows] = await db.execute(`
        SELECT ${allSelect}
        FROM products p
        ${ovJoin.joinSql}
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE ${allWhere}
        ORDER BY p.name ASC
      `, allParams);
      const rowIds = rows.map((r) => r.id);
      const [locMap, ovMap] = await Promise.all([
        hydrateLocationsMap('product_locations', 'product_id', rowIds),
        hydrateLocationOverridesMap('product_locations', 'product_id', rowIds, PRODUCT_OVERRIDE_COLS),
      ]);
      const allFormatted = rows.map((r) => {
        const locs = locMap.get(Number(r.id)) || [];
        return {
          ...r,
          ...formatProductServingSchedule(r),
          location_id: singleLocId || locs[0]?.id || null,
          location_ids: locs.map((l) => l.id),
          locations: locs,
          location_overrides: ovMap.get(Number(r.id)) || [],
          price: parseFloat(r.price) || 0.0,
          label_printer_enabled: Boolean(r.label_printer_enabled),
          has_variations: Boolean(r.has_variations),
          ...formatProductTaxFields(r),
        };
      });
      await attachVariationsToProducts(db, businessId, allFormatted, {
        locationId: singleLocId,
        allowedLocationIds: req.locationScope === 'all' ? req.locationIds || [] : null,
      });
      return res.status(200).json({
        success: true,
        business_id: businessId,
        location_id: req.locationId,
        products: allFormatted,
      });
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(200, Math.max(1, parseInt(limit, 10) || 20));
    const offset = (pageNum - 1) * limitNum;

    const selectFields = buildEffectiveProductSelectSql('p', 'pl_ov');
    let countSql = `
      SELECT COUNT(*) as total
      FROM products p
      ${ovJoin.joinSql}
      LEFT JOIN categories c ON p.category_id = c.id
    `;
    let dataSql = `
      SELECT ${selectFields}, c.name AS category_name
      FROM products p
      ${ovJoin.joinSql}
      LEFT JOIN categories c ON p.category_id = c.id
    `;

    const whereClauses = singleLocId ? ['p.business_id = ?'] : ['p.business_id = ?', prodLocFilter.clause];
    const queryParams = singleLocId
      ? [...ovJoin.params, businessId]
      : [...ovJoin.params, businessId, ...prodLocFilter.params];

    const hasSearch = Boolean(search && String(search).trim() !== '');
    if (hasSearch) {
      const term = `%${String(search).trim()}%`;
      whereClauses.push(
        `(p.name LIKE ? OR p.sku LIKE ? OR c.name LIKE ? OR p.brand LIKE ? OR p.subtitle LIKE ? OR p.barcode LIKE ?
          OR EXISTS (
            SELECT 1 FROM product_variations pv_s
            WHERE pv_s.product_id = p.id AND pv_s.is_deleted = 0
              AND (pv_s.sku LIKE ? OR pv_s.barcode LIKE ? OR pv_s.combination_label LIKE ?)
          ))`
      );
      queryParams.push(term, term, term, term, term, term, term, term, term);
    }

    if (status && (status === 'Active' || status === 'Inactive')) {
      whereClauses.push("COALESCE(pl_ov.status, 'Active') = ?");
      queryParams.push(status);
    }

    if (category_id && !isNaN(parseInt(category_id, 10))) {
      whereClauses.push('p.category_id = ?');
      queryParams.push(parseInt(category_id, 10));
    }

    if (product_type && ['normal', 'modifier', 'combo'].includes(product_type)) {
      whereClauses.push('p.product_type = ?');
      queryParams.push(product_type);
    }

    if (product_type_not && ['normal', 'modifier', 'combo'].includes(product_type_not)) {
      whereClauses.push('(p.product_type IS NULL OR p.product_type != ?)');
      queryParams.push(product_type_not);
    }

    if (updated_since && String(updated_since).trim() !== '') {
      const parsedSince = new Date(updated_since);
      if (!isNaN(parsedSince.getTime())) {
        whereClauses.push('GREATEST(p.updated_at, COALESCE(pl_ov.updated_at, p.updated_at)) > ?');
        queryParams.push(parsedSince);
      }
    }

    const whereStr = ' WHERE ' + whereClauses.join(' AND ');
    countSql += whereStr;
    dataSql += whereStr;

    const orderBy = hasSearch ? 'ORDER BY p.name ASC, p.id ASC' : 'ORDER BY p.created_at DESC';
    dataSql += ` ${orderBy} LIMIT ${limitNum} OFFSET ${offset}`;

    const [countResult] = await db.execute(countSql, queryParams);
    const total = countResult[0].total;

    const [rows] = await db.execute(dataSql, queryParams);
    const rowIds = rows.map((r) => r.id);
    const [locationsMap, overridesMap] = await Promise.all([
      hydrateLocationsMap('product_locations', 'product_id', rowIds),
      hydrateLocationOverridesMap('product_locations', 'product_id', rowIds, PRODUCT_OVERRIDE_COLS),
    ]);

    const formattedProducts = await Promise.all(
      rows.map((row) =>
        formatProduct(row, {
          skipModifierSets: true,
          skipVariations: true,
          locationsMap,
          overridesMap,
          locationId: singleLocId,
        })
      )
    );
    await attachModifierSetsToFormattedProducts(db, businessId, formattedProducts, {
      locationId: singleLocId,
    });
    await attachVariationsToProducts(db, businessId, formattedProducts, {
      locationId: singleLocId,
      allowedLocationIds: req.locationScope === 'all' ? req.locationIds || [] : null,
      includeLocationOverrides: true,
    });

    const totalPages = Math.ceil(total / limitNum) || 1;

    // Aggregate statistics scoped strictly to business_id & selected/authorized location(s)
    const [statTotalProds] = await db.execute(
      singleLocId
        ? `SELECT COUNT(*) as cnt FROM products p INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE p.business_id = ?`
        : `SELECT COUNT(*) as cnt FROM products p WHERE p.business_id = ? AND ${prodLocFilter.clause}`,
      singleLocId ? [singleLocId, businessId] : [businessId, ...prodLocFilter.params]
    );
    const [statCategories] = await db.execute(
      `SELECT COUNT(*) as cnt FROM categories c WHERE c.business_id = ? AND ${catLocFilter.clause}`,
      [businessId, ...catLocFilter.params]
    );
    const [statActiveItems] = await db.execute(
      singleLocId
        ? `SELECT COUNT(*) as cnt FROM products p INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ? WHERE p.business_id = ? AND COALESCE(pl_ov.status, 'Active') = 'Active'`
        : `SELECT COUNT(*) as cnt FROM products p ${ovJoin.joinSql} WHERE p.business_id = ? AND COALESCE(pl_ov.status, 'Active') = 'Active' AND ${prodLocFilter.clause}`,
      singleLocId ? [singleLocId, businessId] : [...ovJoin.params, businessId, ...prodLocFilter.params]
    );
    const [statLowStock] = await db.execute(
      singleLocId
        ? `SELECT COUNT(*) as cnt
             FROM products p
             INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
             LEFT JOIN stocks st_ov
               ON st_ov.business_id = p.business_id
              AND st_ov.location_id = pl_ov.location_id
              AND st_ov.product_id = p.id
              AND st_ov.variation_scope_id = 0
            WHERE p.business_id = ?
              AND COALESCE(pl_ov.track_stock, 0) = 1
              AND COALESCE(st_ov.stock, 0) < 10`
        : `SELECT COUNT(*) as cnt
             FROM products p
             ${ovJoin.joinSql}
             LEFT JOIN stocks st_ov
               ON st_ov.business_id = p.business_id
              AND st_ov.location_id = pl_ov.location_id
              AND st_ov.product_id = p.id
              AND st_ov.variation_scope_id = 0
            WHERE p.business_id = ?
              AND COALESCE(pl_ov.track_stock, 0) = 1
              AND COALESCE(st_ov.stock, 0) < 10
              AND ${prodLocFilter.clause}`,
      singleLocId ? [singleLocId, businessId] : [...ovJoin.params, businessId, ...prodLocFilter.params]
    );

    // Every Product API call from POS sends terminal_id (query param or header).
    const reqTerminalId = parseTerminalId(
      req.query.terminal_id ?? req.headers['x-terminal-id']
    );

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: req.locationId,
      ...(reqTerminalId ? { terminal_id: reqTerminalId } : {}),
      products: formattedProducts,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages,
      },
      stats: {
        totalProducts: statTotalProds[0].cnt,
        totalCategories: statCategories[0].cnt,
        activeItems: statActiveItems[0].cnt,
        lowStock: statLowStock[0].cnt,
      },
    });
  } catch (error) {
    console.error('getProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/products/:id - Get Product by ID
// ─────────────────────────────────────────
async function getProductById(req, res) {
  try {
    const { id } = req.params;
    const businessId = resolveExplicitBusinessId(req);
    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const selectFields = buildEffectiveProductSelectSql('p', 'pl_ov');
    const ovJoin = singleLocId
      ? {
          joinSql: 'INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [singleLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    let sql = `SELECT ${selectFields}, c.name AS category_name
       FROM products p
       ${ovJoin.joinSql}
       LEFT JOIN categories c ON p.category_id = c.id
       WHERE p.id = ?${singleLocId ? '' : ` AND ${prodLocFilter.clause}`}`;
    const params = singleLocId ? [...ovJoin.params, id] : [...ovJoin.params, id, ...prodLocFilter.params];
    if (businessId) {
      sql += ' AND p.business_id = ?';
      params.push(businessId);
    }
    const [rows] = await db.execute(sql, params);

    if (rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }

    const formattedProduct = await formatProduct(rows[0], {
      locationId: singleLocId,
      includeVariationOverrides: true,
    });

    return res.status(200).json({
      success: true,
      product: formattedProduct,
    });
  } catch (error) {
    console.error('getProductById error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// GET /api/products/barcode/:barcode - Scan lookup
// ─────────────────────────────────────────
/**
 * Resolves a scanned code to the product that carries it.
 *
 * The scanned value *is* the SKU. A product's barcode is generated from its
 * SKU and carries nothing else, so the scan comes back as the same string that
 * is stored in `sku` and the lookup is an exact match on that column.
 *
 * The `barcode` column is tried second, and only second. It exists for
 * products that were given a manufacturer's number before the SKU became the
 * barcode; nothing writes it any more. SKU wins a tie because that is the
 * value every printed label now carries.
 *
 * The one entry point for every scan in the POS — the Barcode Scanner screen,
 * the Dine-In cart and the Quick Sale cart all arrive here. Deliberately not
 * folded into `getProducts`'s search: search is a fuzzy LIKE across five
 * columns that can return a list, while a scan is an exact single-column hit
 * that must return one product or nothing. Ringing up a near-match because the
 * scanned characters happened to appear inside another product's name is the
 * one outcome a till must never produce.
 *
 * Answers 404 with `found: false` when nothing matches, which is what drives
 * the "Product Not Found" state rather than an error toast.
 */
async function getProductByBarcode(req, res) {
  try {
    const code = normalizeCode(req.params.barcode);

    if (code === null) {
      return res.status(400).json({
        success: false,
        found: false,
        message: 'A barcode is required.',
      });
    }

    const businessId = resolveExplicitBusinessId(req);
    const singleLocId = req.locationScope === 'single' && req.locationId ? Number(req.locationId) : null;
    const allowedLocIds = req.locationScope === 'all' ? req.locationIds || [] : null;
    const prodLocFilter = buildJunctionLocationFilterSql('product_locations', 'product_id', 'p', req);
    const selectFields = buildEffectiveProductSelectSql('p', 'pl_ov');
    const ovJoin = singleLocId
      ? {
          joinSql: 'INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [singleLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);

    // 1. Check variation combinations FIRST so exact variation SKU/barcode immediately resolves parent + variation
    if (businessId) {
      const matchedVariation = await findVariationByScanCode(db, businessId, code, {
        locationId: singleLocId,
        allowedLocationIds: allowedLocIds,
      });
      if (matchedVariation) {
        const [varProdRows] = await db.execute(
          `SELECT ${selectFields}, c.name AS category_name
           FROM products p
           ${ovJoin.joinSql}
           LEFT JOIN categories c ON p.category_id = c.id
           WHERE p.id = ? AND p.business_id = ?${singleLocId ? '' : ` AND ${prodLocFilter.clause}`}
           LIMIT 1`,
          singleLocId
            ? [...ovJoin.params, matchedVariation.product_id, businessId]
            : [...ovJoin.params, matchedVariation.product_id, businessId, ...prodLocFilter.params]
        );
        if (varProdRows.length > 0) {
          const formattedVarProd = await formatProduct(varProdRows[0], { locationId: singleLocId });
          return res.status(200).json({
            success: true,
            found: true,
            match_type: 'variation',
            matched_variation: matchedVariation,
            product: formattedVarProd,
          });
        }
      }
    }

    // 2. Fallback to master `products` (`sku` then `barcode`)
    let sql = `SELECT ${selectFields}, c.name AS category_name
         FROM products p
         ${ovJoin.joinSql}
         LEFT JOIN categories c ON p.category_id = c.id
        WHERE (p.sku = ? OR p.barcode = ?)${singleLocId ? '' : ` AND ${prodLocFilter.clause}`}`;
    const params = singleLocId ? [...ovJoin.params, code, code] : [...ovJoin.params, code, code, ...prodLocFilter.params];
    if (businessId) {
      sql += ' AND p.business_id = ?';
      params.push(businessId);
    }
    sql += ' ORDER BY (p.sku = ?) DESC LIMIT 1';
    params.push(code);

    const [rows] = await db.execute(sql, params);

    if (rows.length === 0) {
      return res.status(404).json({
        success: true,
        found: false,
        message: 'Scanned barcode could not be matched to an existing product.',
      });
    }

    const formattedBarcodeProd = await formatProduct(rows[0], { locationId: singleLocId });
    return res.status(200).json({
      success: true,
      found: true,
      match_type: 'product',
      matched_variation: null,
      product: formattedBarcodeProd,
    });
  } catch (error) {
    console.error('getProductByBarcode error:', error);
    return res.status(500).json({
      success: false,
      found: false,
      message: 'Internal server error.',
    });
  }
}

/**
 * Parses and validates location-override product columns (price, stock, tracking,
 * status, and serving schedule) against an optional fallback row.
 */
async function buildProductLocationOverrideValues(
  input = {},
  baseRow = {},
  { requirePrice = false, businessId = null, locationId = null, enforceModuleAllowed = true } = {}
) {
  const rawPrice = input.price !== undefined ? input.price : baseRow.price;
  if (requirePrice && (rawPrice === undefined || rawPrice === null || isNaN(parseFloat(rawPrice)))) {
    return { ok: false, message: 'Valid price is required.' };
  }
  const productPrice =
    rawPrice !== undefined && rawPrice !== null && !isNaN(parseFloat(rawPrice))
      ? parseFloat(rawPrice)
      : parseFloat(baseRow.price || 0);

  const trackStockProvided = input.track_stock !== undefined;
  const trackStockBool = trackStockProvided
    ? (input.track_stock === true || input.track_stock === 1 || input.track_stock === '1' || input.track_stock === 'true')
    : Boolean(baseRow.track_stock);
  const trackStockVal = trackStockBool ? 1 : 0;

  let productStock = 0;
  if (trackStockBool) {
    productStock =
      input.stock !== undefined
        ? Math.max(0, parseInt(input.stock, 10) || 0)
        : (parseInt(baseRow.stock, 10) || 0);
  }

  let productStockStatus;
  if (trackStockBool) {
    if (productStock === 0) {
      productStockStatus = 'OutOfStock';
    } else {
      productStockStatus =
        input.stock_status !== undefined
          ? normalizeStockStatus(input.stock_status)
          : (baseRow.stock_status === 'OutOfStock' ? 'InStock' : normalizeStockStatus(baseRow.stock_status));
    }
  } else {
    productStockStatus = normalizeStockStatus(
      input.stock_status,
      normalizeStockStatus(baseRow.stock_status)
    );
  }

  const statusInput = input.status !== undefined ? input.status : baseRow.status;
  const productStatus = statusInput === 'Inactive' ? 'Inactive' : 'Active';

  const labelPrinterVal =
    input.label_printer_enabled !== undefined
      ? (parseLabelPrinterEnabled(input.label_printer_enabled) ? 1 : 0)
      : (baseRow.label_printer_enabled ? 1 : 0);

  const schedRes = parseServingScheduleInput(input, baseRow);
  if (!schedRes.ok) {
    return { ok: false, message: schedRes.message };
  }
  const schedule = schedRes.schedule;

  const prodTaxRes = await parseAndValidateProductTaxInput(input, baseRow, {
    businessId,
    locationId,
    enforceModuleAllowed,
  });
  if (!prodTaxRes.ok) {
    return { ok: false, statusCode: prodTaxRes.statusCode || 400, message: prodTaxRes.message };
  }

  return {
    ok: true,
    trackStockBool,
    productStock,
    values: {
      price: productPrice,
      stock: productStock,
      track_stock: trackStockVal,
      stock_status: productStockStatus,
      label_printer_enabled: labelPrinterVal,
      status: productStatus,
      serving_start_date: schedule.serving_start_date,
      serving_end_date: schedule.serving_end_date,
      serving_start_time: schedule.serving_start_time,
      serving_end_time: schedule.serving_end_time,
      serving_days: schedule.serving_days,
      serving_sequence: schedule.serving_sequence,
      ...prodTaxRes.values,
    },
  };
}

/**
 * Normalizes `new_location_assignments` payloads into validated override entries.
 */
async function normalizeProductNewAssignments(rawAssignments = [], fallbackRow = {}, businessId = null) {
  const normalized = [];
  for (const entry of rawAssignments) {
    const mode = String(entry?.mode || 'same').toLowerCase();
    if (mode === 'custom' || mode === 'another') {
      const ovRes = await buildProductLocationOverrideValues(entry.values || {}, fallbackRow, {
        requirePrice: false,
        businessId,
        locationId: entry.location_id || null,
      });
      if (!ovRes.ok) {
        return { ok: false, statusCode: ovRes.statusCode || 400, message: `Location ${entry.location_id}: ${ovRes.message}` };
      }
      normalized.push({ location_id: entry.location_id, mode: 'custom', values: ovRes.values });
    } else {
      normalized.push({ location_id: entry.location_id, mode: 'same' });
    }
  }
  return { ok: true, assignments: normalized };
}

/**
 * Broadcasts terminal delta sync markers and Socket.IO product/stock updates
 * scoped strictly to the impacted locations.
 */
async function emitProductUpdateAndSync({
  productId,
  effectiveBizId,
  updatedLocationIds = [],
  removedLocIds = [],
  formattedProduct,
  originTerminalId = null,
}) {
  let parentComboIds = [];
  try {
    parentComboIds = await getParentComboProductIdsForChildIds(
      db,
      effectiveBizId,
      [parseInt(productId, 10)]
    );
  } catch (_) {}

  const syncEntities = [];
  if (updatedLocationIds.length > 0) {
    syncEntities.push({
      entityType: 'product',
      entityId: productId,
      changeType: 'updated',
      locationIds: updatedLocationIds,
    });
    for (const cid of parentComboIds) {
      if (cid !== parseInt(productId, 10)) {
        syncEntities.push({
          entityType: 'product',
          entityId: cid,
          changeType: 'updated',
          locationIds: updatedLocationIds,
        });
      }
    }
  }
  if (removedLocIds.length > 0) {
    syncEntities.push({
      entityType: 'product',
      entityId: productId,
      changeType: 'deleted',
      locationIds: removedLocIds,
    });
  }

  const syncTrack = await markEntitiesUpdatedForAllTerminals(
    syncEntities,
    effectiveBizId,
    { excludeTerminalId: originTerminalId }
  );
  const emitBizId = syncTrack.businessId || effectiveBizId;

  if (emitBizId) {
    try {
      if (updatedLocationIds.length > 0) {
        emitToBusiness(emitBizId, 'product.updated', {
          ...formattedProduct,
          business_id: emitBizId,
          location_id: updatedLocationIds[0],
          location_ids: updatedLocationIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
        });
        emitToBusiness(emitBizId, 'stock.updated', {
          business_id: emitBizId,
          location_id: updatedLocationIds[0],
          location_ids: updatedLocationIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
          updates: [{
            product_id: formattedProduct.id,
            stock: formattedProduct.stock,
            track_stock: formattedProduct.track_stock,
            stock_status: formattedProduct.stock_status,
          }],
        });
      }
      if (removedLocIds.length > 0) {
        emitToBusiness(emitBizId, 'product.deleted', {
          business_id: emitBizId,
          product_id: parseInt(productId, 10),
          location_id: removedLocIds[0],
          location_ids: removedLocIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
        });
      }
    } catch (_) { }
  }
}

// ─────────────────────────────────────────
// PUT /api/products/:id - Update Product
// ─────────────────────────────────────────
async function updateProduct(req, res) {
  try {
    const { id } = req.params;
    const {
      name,
      subtitle,
      category_id,
      sku,
      barcode,
      brand,
      price,
      stock,
      track_stock,
      label_printer_enabled,
      status,
      stock_status,
      image_url,
      product_type = 'normal',
      modifiers = [],
      combo_item_ids = [],
    } = req.body;

    const explicitBizId = resolveExplicitBusinessId(req);

    let checkSql = 'SELECT * FROM products WHERE id = ?';
    const checkParams = [id];
    if (explicitBizId) {
      checkSql += ' AND business_id = ?';
      checkParams.push(explicitBizId);
    }
    const [existing] = await db.execute(checkSql, checkParams);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }
    const effectiveBizId = existing[0].business_id ? String(existing[0].business_id).trim() : explicitBizId;
    const oldLocIds = await getEntityLocationIds(db, 'product_locations', 'product_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      return res.status(403).json({ success: false, message: 'Forbidden: Product outside your authorized locations.' });
    }

    const originTerminalId = resolveOriginTerminalId(req);
    const editScopeRaw = String(req.body?.edit_scope || '').trim().toLowerCase();
    const explicitBodyLoc = req.body?.location_id !== undefined ? parseLocationIds([req.body.location_id])[0] || null : null;
    const explicitQueryLoc = req.query?.location_id !== undefined ? parseLocationIds([req.query.location_id])[0] || null : null;
    const targetLocId = explicitBodyLoc || explicitQueryLoc || resolveTargetLocationIdFromReq(req);

    let newLocationAssignments = parseNewLocationAssignments(req.body?.new_location_assignments);
    if (editScopeRaw === 'assign_locations' && newLocationAssignments.length === 0 && Array.isArray(req.body?.location_ids)) {
      const requestedIds = parseLocationIds(req.body.location_ids);
      newLocationAssignments = requestedIds
        .filter((lid) => !oldLocIds.includes(lid))
        .map((lid) => ({ location_id: lid, mode: 'same' }));
    }

    // Mode A: Assigning additional location(s) from the Edit location picker popup
    if (editScopeRaw === 'assign_locations') {
      const sourceLocId = parseLocationIds([req.body?.source_location_id ?? req.query?.source_location_id])[0] || oldLocIds[0] || null;
      let baseRow = existing[0];
      if (sourceLocId) {
        const [srcRows] = await db.execute(
          `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}
           FROM products p
           LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
           WHERE p.id = ?`,
          [sourceLocId, id]
        );
        if (srcRows.length > 0) baseRow = srcRows[0];
      }

      const baseOvRes = await buildProductLocationOverrideValues(req.body || {}, baseRow, {
        requirePrice: false,
        businessId: effectiveBizId,
        locationId: sourceLocId,
      });
      if (!baseOvRes.ok) {
        return res.status(baseOvRes.statusCode || 400).json({ success: false, message: baseOvRes.message });
      }
      const normRes = await normalizeProductNewAssignments(newLocationAssignments, baseRow, effectiveBizId);
      if (!normRes.ok) {
        return res.status(normRes.statusCode || 400).json({ success: false, message: normRes.message });
      }
      if (normRes.assignments.length === 0) {
        return res.status(400).json({ success: false, message: 'Select at least one unassigned location to add.' });
      }

      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'product_locations',
        fkColumn: 'product_id',
        businessId: effectiveBizId,
        entityId: id,
        targetLocationId: null,
        currentValues: baseOvRes.values,
        newLocationAssignments: normRes.assignments,
        allowedCols: PRODUCT_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }

      const customVarMapByLoc = new Map();
      for (const assignment of normRes.assignments) {
        const isCustom = assignment.mode === 'custom' || assignment.mode === 'another';
        const rawAssign = newLocationAssignments.find((na) => Number(na.location_id) === Number(assignment.location_id));
        if (rawAssign && Array.isArray(rawAssign.values?.variation_locations)) {
          const vm = new Map();
          for (const vl of rawAssign.values.variation_locations) {
            const vid = parseInt(vl?.variation_id ?? vl?.id, 10);
            if (vid > 0) vm.set(vid, vl);
          }
          customVarMapByLoc.set(Number(assignment.location_id), vm);
        }
        const vals = isCustom ? assignment.values : baseOvRes.values;
        if (vals.track_stock && vals.stock > 0) {
          try {
            await db.execute(
              `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
               VALUES (?, ?, ?, NULL, ?)
               ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
              [effectiveBizId, assignment.location_id, id, vals.stock]
            );
            await db.execute(
              `INSERT INTO stock_movements (business_id, location_id, product_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
               VALUES (?, ?, ?, ?, 'Initial', ?, 0, ?, 'Initial stock on location assign')`,
              [effectiveBizId, assignment.location_id, id, req.user?.id || null, vals.stock, vals.stock]
            );
          } catch (smErr) {
            console.error('Failed to seed stock on assign_locations:', smErr.message);
          }
        }
      }
      await seedVariationLocationsForNewBranches(
        effectiveBizId,
        id,
        scopeRes.updatedLocationIds,
        sourceLocId,
        customVarMapByLoc,
        req.user?.id || null
      );

      const previewLocId = sourceLocId || scopeRes.updatedLocationIds[0] || null;
      const previewOvJoin = previewLocId
        ? {
            joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
            params: [previewLocId],
          }
        : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
      const [updatedRows] = await db.execute(
        `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
         FROM products p
         LEFT JOIN categories c ON p.category_id = c.id
         ${previewOvJoin.joinSql}
         WHERE p.id = ?`,
        [...previewOvJoin.params, id]
      );
      const formattedProduct = await formatProduct(updatedRows[0], {
        locationId: previewLocId,
        includeVariationOverrides: true,
      });

      await emitProductUpdateAndSync({
        productId: id,
        effectiveBizId,
        updatedLocationIds: scopeRes.updatedLocationIds,
        removedLocIds: [],
        formattedProduct,
        originTerminalId,
      });

      return res.status(200).json({
        success: true,
        message: 'Location(s) assigned to product successfully.',
        updated_location_ids: scopeRes.updatedLocationIds,
        product: formattedProduct,
      });
    }

    // Mode B: Single-location scoped edit (updates ONLY targetLocId + optional newly assigned locations)
    const isSingleLocationEdit =
      editScopeRaw === 'location' ||
      ((explicitBodyLoc !== null || explicitQueryLoc !== null) && editScopeRaw !== 'master' && editScopeRaw !== 'all');

    if (isSingleLocationEdit) {
      if (!targetLocId) {
        return res.status(400).json({ success: false, message: 'location_id is required for location edit.' });
      }
      const targetCheck = await validateLocationIdsForBusiness(effectiveBizId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!targetCheck.valid) {
        return res.status(targetCheck.statusCode || 400).json({ success: false, message: targetCheck.message });
      }

      const [prevLocRows] = await db.execute(
        `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov', { singleLoc: true })}
         FROM products p
         LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
         WHERE p.id = ?`,
        [targetLocId, id]
      );
      const prevLocRow = prevLocRows[0] || existing[0];
      const prevLocStock = parseInt(prevLocRow.stock, 10) || 0;

      const locOvRes = await buildProductLocationOverrideValues(req.body || {}, prevLocRow, {
        requirePrice: true,
        businessId: effectiveBizId,
        locationId: targetLocId,
      });
      if (!locOvRes.ok) {
        return res.status(locOvRes.statusCode || 400).json({ success: false, message: locOvRes.message });
      }

      const normRes = await normalizeProductNewAssignments(
        newLocationAssignments,
        {
          ...prevLocRow,
          ...locOvRes.values,
        },
        effectiveBizId
      );
      if (!normRes.ok) {
        return res.status(normRes.statusCode || 400).json({ success: false, message: normRes.message });
      }

      if (req.body?.update_master === true) {
        if (!name || String(name).trim() === '') {
          return res.status(400).json({ success: false, message: 'Product name is required.' });
        }
        const validProductType = ['normal', 'modifier', 'combo'].includes(product_type) ? product_type : existing[0].product_type;
        const trimmedName = String(name).trim();
        const trimmedSubtitle = subtitle !== undefined ? (subtitle ? String(subtitle).trim() : null) : existing[0].subtitle;
        const trimmedSku = sku !== undefined ? normalizeCode(sku) : existing[0].sku;
        const normalizedBarcode = barcode === undefined ? normalizeCode(existing[0].barcode) : normalizeCode(barcode);
        const trimmedBrand = brand !== undefined ? (brand ? String(brand).trim() : null) : existing[0].brand;
        const trimmedImageUrl = image_url === undefined ? normalizeImageUrl(existing[0].image_url) : normalizeImageUrl(image_url);
        const catId = category_id !== undefined ? (category_id ? parseInt(category_id, 10) : null) : existing[0].category_id;

        const conflict = await skuConflict(trimmedSku, id, effectiveBizId);
        if (conflict) return res.status(409).json({ success: false, message: conflict });

        if (normalizedBarcode !== null) {
          const bCheck = await assertUniqueProductAndVariationCodes(db, effectiveBizId, {
            barcode: normalizedBarcode,
            excludeProductId: id,
          });
          if (!bCheck.ok) {
            return res.status(409).json({ success: false, message: bCheck.message });
          }
        }

        await db.execute(
          `UPDATE products
           SET name = ?, subtitle = ?, category_id = ?, sku = ?, barcode = ?, brand = ?, image_url = ?, product_type = ?
           WHERE id = ?`,
          [trimmedName, trimmedSubtitle, catId, trimmedSku, normalizedBarcode, trimmedBrand, trimmedImageUrl, validProductType, id]
        );
        await db.execute('DELETE FROM combo_items WHERE combo_id = ?', [id]);
        if (validProductType === 'combo' && Array.isArray(combo_item_ids) && combo_item_ids.length > 0) {
          for (const itemId of combo_item_ids) {
            const itemInt = parseInt(itemId, 10);
            if (!isNaN(itemInt)) {
              await db.execute(
                'INSERT INTO combo_items (combo_id, item_product_id) VALUES (?, ?)',
                [id, itemInt]
              );
            }
          }
        }
      }

      const scopeRes = await applyLocationScopedEdit(db, {
        junctionTable: 'product_locations',
        fkColumn: 'product_id',
        businessId: effectiveBizId,
        entityId: id,
        targetLocationId: targetLocId,
        currentValues: locOvRes.values,
        newLocationAssignments: normRes.assignments,
        allowedCols: PRODUCT_OVERRIDE_COLS,
        user: req.user || null,
      });
      if (!scopeRes.valid) {
        return res.status(scopeRes.statusCode || 400).json({ success: false, message: scopeRes.message });
      }

      const hasExplicitLocStock =
        req.body?.stock !== undefined &&
        req.body?.stock !== null &&
        String(req.body.stock).trim() !== '';
      if (hasExplicitLocStock && locOvRes.trackStockBool) {
        const sConn = await db.getConnection();
        try {
          await sConn.beginTransaction();
          await stockService.upsertStockRecord(sConn, {
            businessId: effectiveBizId,
            locationId: targetLocId,
            productId: id,
            variationId: null,
            stock: locOvRes.productStock,
            trackStock: true,
            terminalId: originTerminalId,
            userId: req.user?.id || null,
            notes: 'Stock updated in product location edit',
          });
          await sConn.commit();
        } catch (stErr) {
          try { await sConn.rollback(); } catch (_) {}
          console.error('Failed to update stocks on location updateProduct:', stErr.message);
        } finally {
          sConn.release();
        }
      }

      if (Array.isArray(req.body?.variation_locations)) {
        await applyVariationLocationOverridesForBranch(
          effectiveBizId,
          id,
          targetLocId,
          req.body.variation_locations,
          { actorUserId: req.user?.id || null, terminalId: originTerminalId }
        );
      }

      if (req.body?.update_master === true && (Array.isArray(req.body?.variations) || req.body?.has_variations === false)) {
        const vConn = await db.getConnection();
        try {
          await vConn.beginTransaction();
          await saveProductVariationsTransactional(vConn, {
            businessId: effectiveBizId,
            productId: id,
            locationId: targetLocId,
            targetLocationIds: scopeRes.updatedLocationIds,
            attributes: Array.isArray(req.body?.variation_attributes) ? req.body.variation_attributes : [],
            variations: req.body?.has_variations === false ? [] : (req.body.variations || []),
            replaceAll: true,
            actorUserId: req.user?.id || null,
            terminalId: originTerminalId,
            preserveOtherLocations: req.body?.apply_to_all_locations !== true,
          });
          await vConn.commit();
        } catch (vErr) {
          try { await vConn.rollback(); } catch (_) {}
          if (vErr?.status && vErr.status >= 400 && vErr.status < 500) {
            return res.status(vErr.status).json({ success: false, message: vErr.message });
          }
          throw vErr;
        } finally {
          vConn.release();
        }
      }

      const [updated] = await db.execute(
        `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov', { singleLoc: true })}, c.name AS category_name
         FROM products p
         LEFT JOIN categories c ON p.category_id = c.id
         LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?
         WHERE p.id = ?`,
        [targetLocId, id]
      );
      const formattedProduct = await formatProduct(updated[0], {
        locationId: targetLocId,
        includeVariationOverrides: true,
      });

      await emitProductUpdateAndSync({
        productId: id,
        effectiveBizId,
        updatedLocationIds: scopeRes.updatedLocationIds,
        removedLocIds: [],
        formattedProduct,
        originTerminalId,
      });

      return res.status(200).json({
        success: true,
        message: 'Product updated for selected location.',
        product: formattedProduct,
      });
    }

    // Mode C: Full master update (no single-location isolation)
    let nextLocationIds = oldLocIds;
    const hasExplicitLocPayload = req.body?.location_ids !== undefined || req.body?.location_id !== undefined;
    if (hasExplicitLocPayload) {
      const locCheck = await resolveWriteLocationIds(req, { multi: true, requireActive: false });
      if (!locCheck.valid) {
        return res.status(locCheck.statusCode || 400).json({ success: false, message: locCheck.message });
      }
      nextLocationIds = locCheck.locationIds;
    }

    if (!name || String(name).trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Product name is required.',
      });
    }

    if (price === undefined || price === null || isNaN(parseFloat(price))) {
      return res.status(400).json({
        success: false,
        message: 'Valid price is required.',
      });
    }

    const validProductType = ['normal', 'modifier', 'combo'].includes(product_type)
      ? product_type
      : 'normal';

    const trimmedName = String(name).trim();
    const trimmedSubtitle = subtitle ? String(subtitle).trim() : null;
    const trimmedSku = normalizeCode(sku);

    // Left alone when the request does not mention it. The product form has no
    // barcode field any more — the SKU is the barcode — so defaulting to null
    // here would silently wipe the stored code of every legacy product the
    // moment somebody corrected its price.
    const normalizedBarcode =
      barcode === undefined ? normalizeCode(existing[0].barcode) : normalizeCode(barcode);

    const trimmedBrand = brand ? String(brand).trim() : null;
    const trimmedImageUrl = image_url === undefined ? normalizeImageUrl(existing[0].image_url) : normalizeImageUrl(image_url);
    const catId = category_id ? parseInt(category_id, 10) : null;

    const baseOvJoin = (req.locationId || oldLocIds[0])
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [req.locationId || oldLocIds[0]],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [baseProdRows] = await db.execute(
      `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}
       FROM products p
       ${baseOvJoin.joinSql}
       WHERE p.id = ?`,
      [...baseOvJoin.params, id]
    );
    const baseProdRow = baseProdRows[0] || existing[0];
    const prevMasterStock = parseInt(baseProdRow.stock, 10) || 0;

    const masterOvRes = await buildProductLocationOverrideValues(req.body || {}, baseProdRow, {
      requirePrice: true,
      businessId: effectiveBizId,
      locationId: req.locationId || oldLocIds[0] || null,
    });
    if (!masterOvRes.ok) {
      return res.status(masterOvRes.statusCode || 400).json({
        success: false,
        message: masterOvRes.message,
      });
    }
    const trackStockBool = masterOvRes.trackStockBool;
    const productStock = masterOvRes.productStock;
    const mv = masterOvRes.values;

    const conflict = await skuConflict(trimmedSku, id, effectiveBizId);
    if (conflict) {
      return res.status(409).json({ success: false, message: conflict });
    }

    if (normalizedBarcode !== null) {
      const bCheck = await assertUniqueProductAndVariationCodes(db, effectiveBizId, {
        barcode: normalizedBarcode,
        excludeProductId: id,
      });
      if (!bCheck.ok) {
        return res.status(409).json({
          success: false,
          message: bCheck.message,
        });
      }
    }

    await db.execute(
      `UPDATE products
       SET name = ?, subtitle = ?, category_id = ?, sku = ?, barcode = ?, brand = ?, image_url = ?, product_type = ?
       WHERE id = ?`,
      [
        trimmedName,
        trimmedSubtitle,
        catId,
        trimmedSku,
        normalizedBarcode,
        trimmedBrand,
        trimmedImageUrl,
        validProductType,
        id,
      ]
    );

    if (hasExplicitLocPayload) {
      await syncEntityLocations(db, 'product_locations', 'product_id', effectiveBizId, id, nextLocationIds);
    }

    // Seed newly added locations and push to single/all-location targets when requested
    const addedLocIds = nextLocationIds.filter((lid) => !oldLocIds.includes(lid));
    const locsToWriteOv =
      req.body?.apply_to_all_locations === true || nextLocationIds.length === 1
        ? nextLocationIds
        : addedLocIds;
    if (locsToWriteOv.length > 0) {
      await upsertEntityLocationOverrides(
        db,
        'product_locations',
        'product_id',
        effectiveBizId,
        id,
        locsToWriteOv.map((lid) => ({ location_id: lid, values: mv })),
        PRODUCT_OVERRIDE_COLS
      );
    }

    const bId = effectiveBizId;
    const stockLocId = req.locationId || nextLocationIds[0] || null;
    const hasExplicitMasterStock =
      req.body?.stock !== undefined &&
      req.body?.stock !== null &&
      String(req.body.stock).trim() !== '';
    if (hasExplicitMasterStock && trackStockBool && locsToWriteOv.length > 0 && validProductType !== 'combo') {
      const mConn = await db.getConnection();
      try {
        await mConn.beginTransaction();
        for (const lid of locsToWriteOv) {
          await stockService.upsertStockRecord(mConn, {
            businessId: bId,
            locationId: lid,
            productId: id,
            variationId: null,
            stock: productStock,
            trackStock: true,
            terminalId: originTerminalId,
            userId: req.user?.id || null,
            notes: 'Stock updated in product edit',
          });
        }
        await mConn.commit();
      } catch (smErr) {
        try { await mConn.rollback(); } catch (_) {}
        console.error('Failed to update stocks on updateProduct:', smErr.message);
      } finally {
        mConn.release();
      }
    }

    // Sync legacy inline `modifiers` payload into centralized `modifiers` + `modifier_sets`
    // without touching Admin-managed shared modifier sets when `modifiers` is omitted.
    const hasModifiersField = Object.prototype.hasOwnProperty.call(req.body, 'modifiers');
    if (validProductType !== 'modifier') {
      await syncLegacyModifiersToProductSet(db, effectiveBizId, id, trimmedName, [], {
        previousProductName: existing[0].name,
        locationIds: nextLocationIds,
      });
    } else if (hasModifiersField && Array.isArray(modifiers)) {
      await syncLegacyModifiersToProductSet(db, effectiveBizId, id, trimmedName, modifiers, {
        previousProductName: existing[0].name,
        locationIds: nextLocationIds,
      });
    }

    // Update Combo Items
    await db.execute('DELETE FROM combo_items WHERE combo_id = ?', [id]);
    if (validProductType === 'combo' && Array.isArray(combo_item_ids) && combo_item_ids.length > 0) {
      for (const itemId of combo_item_ids) {
        const itemInt = parseInt(itemId, 10);
        if (!isNaN(itemInt)) {
          await db.execute(
            'INSERT INTO combo_items (combo_id, item_product_id) VALUES (?, ?)',
            [id, itemInt]
          );
        }
      }
    }

    const removedLocIds = oldLocIds.filter((lid) => !nextLocationIds.includes(lid));
    if (removedLocIds.length > 0) {
      const rPh = removedLocIds.map(() => '?').join(', ');
      await db.execute(
        `DELETE FROM product_variation_locations WHERE product_id = ? AND business_id = ? AND location_id IN (${rPh})`,
        [id, effectiveBizId, ...removedLocIds]
      );
    }
    if (addedLocIds.length > 0) {
      await seedVariationLocationsForNewBranches(
        effectiveBizId,
        id,
        addedLocIds,
        oldLocIds[0] || null,
        new Map(),
        req.user?.id || null
      );
    }

    if (validProductType !== 'combo' && (Array.isArray(req.body?.variations) || req.body?.has_variations === false)) {
      const vConn = await db.getConnection();
      try {
        await vConn.beginTransaction();
        await saveProductVariationsTransactional(vConn, {
          businessId: effectiveBizId,
          productId: id,
          locationId: req.locationId ? Number(req.locationId) : null,
          targetLocationIds: nextLocationIds,
          attributes: Array.isArray(req.body?.variation_attributes) ? req.body.variation_attributes : [],
          variations: req.body?.has_variations === false ? [] : (req.body.variations || []),
          replaceAll: true,
          actorUserId: req.user?.id || null,
          terminalId: originTerminalId,
          preserveOtherLocations: req.body?.apply_to_all_locations !== true,
        });
        await vConn.commit();
      } catch (vErr) {
        try { await vConn.rollback(); } catch (_) {}
        if (vErr?.status && vErr.status >= 400 && vErr.status < 500) {
          return res.status(vErr.status).json({ success: false, message: vErr.message });
        }
        throw vErr;
      } finally {
        vConn.release();
      }
    }

    const updatedOvJoin = stockLocId
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [stockLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [updated] = await db.execute(
      `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
       FROM products p
       ${updatedOvJoin.joinSql}
       LEFT JOIN categories c ON p.category_id = c.id
       WHERE p.id = ?`,
      [...updatedOvJoin.params, id]
    );

    const formattedProduct = await formatProduct(updated[0], { includeVariationOverrides: true });
    await emitProductUpdateAndSync({
      productId: id,
      effectiveBizId,
      updatedLocationIds: nextLocationIds,
      removedLocIds,
      formattedProduct,
      originTerminalId,
    });

    return res.status(200).json({
      success: true,
      message: 'Product updated successfully.',
      product: formattedProduct,
    });
  } catch (error) {
    console.error('updateProduct error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// DELETE /api/products/:id - Delete Product
// ─────────────────────────────────────────
async function deleteProduct(req, res) {
  try {
    const { id } = req.params;
    const explicitBizId = resolveExplicitBusinessId(req);

    let checkSql = 'SELECT id, business_id FROM products WHERE id = ?';
    const checkParams = [id];
    if (explicitBizId) {
      checkSql += ' AND business_id = ?';
      checkParams.push(explicitBizId);
    }
    const [existing] = await db.execute(checkSql, checkParams);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }
    const effectiveBizId = existing[0].business_id ? String(existing[0].business_id).trim() : explicitBizId;
    const oldLocIds = await getEntityLocationIds(db, 'product_locations', 'product_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      return res.status(403).json({ success: false, message: 'Forbidden: Product outside your authorized locations.' });
    }

    let affectedSetIds = [];
    let parentComboIds = [];
    try {
      const [mspRows] = await db.execute(
        'SELECT DISTINCT modifier_set_id FROM modifier_set_products WHERE product_id = ?',
        [id]
      );
      affectedSetIds = mspRows.map((r) => Number(r.modifier_set_id));
      parentComboIds = await getParentComboProductIdsForChildIds(
        db,
        effectiveBizId,
        [parseInt(id, 10)]
      );
    } catch (_) {}

    await db.execute('DELETE FROM product_locations WHERE product_id = ? AND business_id = ?', [id, effectiveBizId]);
    await db.execute('DELETE FROM products WHERE id = ?', [id]);

    const originTerminalId = resolveOriginTerminalId(req);
    const delEntities = [{ entityType: 'product', entityId: id, changeType: 'deleted' }];
    for (const sid of affectedSetIds) {
      delEntities.push({ entityType: 'modifier_set', entityId: sid, changeType: 'updated' });
    }
    for (const cid of parentComboIds) {
      if (cid !== parseInt(id, 10)) {
        delEntities.push({ entityType: 'product', entityId: cid, changeType: 'updated' });
      }
    }
    const syncTrack = await markEntitiesUpdatedForAllTerminals(
      delEntities,
      effectiveBizId,
      { excludeTerminalId: originTerminalId, locationIds: oldLocIds }
    );
    const bId = syncTrack.businessId || effectiveBizId;
    const delLocIds = oldLocIds.length > 0 ? oldLocIds : (req.locationId ? [Number(req.locationId)] : []);
    if (bId && delLocIds.length > 0) {
      try {
        emitToBusiness(bId, 'product.deleted', {
          business_id: bId,
          product_id: parseInt(id, 10),
          location_id: delLocIds[0],
          location_ids: delLocIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
        });
      } catch (_) { }
    } else if (bId) {
      console.warn(`[Products] Skipping product.deleted socket emit for product ${id}: no valid location_ids.`);
    }

    return res.status(200).json({
      success: true,
      message: 'Product deleted successfully.',
    });
  } catch (error) {
    console.error('deleteProduct error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// PATCH /api/products/:id/stock-status - Toggle availability
// ─────────────────────────────────────────
/**
 * Flips a single product between In Stock and Out of Stock.
 *
 * Separate from updateProduct because the Inventory list toggles this inline,
 * and routing that through the full update would require the caller to resend
 * the whole product — turning a one-tap action into a read-modify-write that
 * can clobber a concurrent edit.
 */
async function updateStockStatus(req, res) {
  try {
    const { id } = req.params;
    const { stock_status } = req.body;
    const explicitBizId = resolveExplicitBusinessId(req);

    if (!STOCK_STATUSES.includes(stock_status)) {
      return res.status(400).json({
        success: false,
        message: `stock_status must be one of: ${STOCK_STATUSES.join(', ')}.`,
      });
    }

    let checkSql = 'SELECT id, business_id FROM products WHERE id = ?';
    const checkParams = [id];
    if (explicitBizId) {
      checkSql += ' AND business_id = ?';
      checkParams.push(explicitBizId);
    }
    const [existing] = await db.execute(checkSql, checkParams);
    if (existing.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Product not found.',
      });
    }
    const effectiveBizId = existing[0].business_id ? String(existing[0].business_id).trim() : explicitBizId;
    const oldLocIds = await getEntityLocationIds(db, 'product_locations', 'product_id', id);
    if (req.user?.role === 'Staff' && !oldLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      return res.status(403).json({ success: false, message: 'Forbidden: Product outside your authorized locations.' });
    }

    const targetLocId = resolveTargetLocationIdFromReq(req);
    let affectedLocIds = oldLocIds;

    if (targetLocId) {
      const targetCheck = await validateLocationIdsForBusiness(effectiveBizId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!targetCheck.valid) {
        return res.status(targetCheck.statusCode || 400).json({ success: false, message: targetCheck.message });
      }
      if (oldLocIds.length > 0 && !oldLocIds.includes(targetLocId)) {
        return res.status(400).json({ success: false, message: 'Product is not assigned to the selected location.' });
      }
      await upsertEntityLocationOverrides(
        db,
        'product_locations',
        'product_id',
        effectiveBizId,
        id,
        [{ location_id: targetLocId, values: { stock_status } }],
        PRODUCT_OVERRIDE_COLS
      );
      affectedLocIds = [targetLocId];
    } else {
      await db.execute('UPDATE product_locations SET stock_status = ? WHERE product_id = ?', [
        stock_status,
        id,
      ]);
    }

    const rowsOvJoin = targetLocId
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [targetLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [rows] = await db.execute(
      `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
         FROM products p
         ${rowsOvJoin.joinSql}
         LEFT JOIN categories c ON p.category_id = c.id
        WHERE p.id = ?`,
      [...rowsOvJoin.params, id]
    );

    const formattedProduct = await formatProduct(rows[0], { locationId: targetLocId || null });
    const originTerminalId = resolveOriginTerminalId(req);

    // Record pending synchronization for impacted terminals
    const syncTrack = await markProductUpdatedForAllTerminals(
      id,
      effectiveBizId,
      'updated',
      { excludeTerminalId: originTerminalId, locationIds: affectedLocIds }
    );
    const bId = syncTrack.businessId || effectiveBizId;

    if (bId && affectedLocIds.length > 0) {
      try {
        emitToBusiness(bId, 'stock.updated', {
          business_id: bId,
          location_id: affectedLocIds[0],
          location_ids: affectedLocIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
          updates: [{
            product_id: parseInt(id, 10),
            stock: formattedProduct.stock,
            track_stock: formattedProduct.track_stock,
            stock_status: stock_status,
          }],
        });
      } catch (_) { }
    } else if (bId) {
      console.warn(`[Products] Skipping stock.updated (status) socket emit for product ${id}: no affected locations.`);
    }

    return res.status(200).json({
      success: true,
      message: stock_status === 'OutOfStock'
        ? 'Product marked out of stock.'
        : 'Product marked in stock.',
      product: formattedProduct,
    });
  } catch (error) {
    console.error('updateStockStatus error:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error.',
    });
  }
}

// ─────────────────────────────────────────
// PATCH /api/products/:id/adjust-stock - Quick stock count adjustment
// ─────────────────────────────────────────
async function adjustStock(req, res) {
  const conn = await db.getConnection();
  try {
    const { id } = req.params;
    const { adjustment, new_stock, notes, track_stock } = req.body;
    const explicitBizId = resolveExplicitBusinessId(req);

    let checkSql = 'SELECT id, business_id, name FROM products WHERE id = ?';
    const checkParams = [id];
    if (explicitBizId) {
      checkSql += ' AND business_id = ?';
      checkParams.push(explicitBizId);
    }
    const [rows] = await db.execute(checkSql, checkParams);
    if (rows.length === 0) {
      conn.release();
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }
    const product = rows[0];
    const effectiveBizId = product.business_id ? String(product.business_id).trim() : explicitBizId;
    const prodLocIds = await getEntityLocationIds(db, 'product_locations', 'product_id', id);
    if (req.user?.role === 'Staff' && !prodLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))) {
      conn.release();
      return res.status(403).json({ success: false, message: 'Forbidden: Product outside your authorized locations.' });
    }

    const targetLocId = resolveTargetLocationIdFromReq(req);
    if (targetLocId) {
      const targetCheck = await validateLocationIdsForBusiness(effectiveBizId, [targetLocId], {
        requireActive: false,
        user: req.user || null,
      });
      if (!targetCheck.valid) {
        conn.release();
        return res.status(targetCheck.statusCode || 400).json({ success: false, message: targetCheck.message });
      }
      if (prodLocIds.length > 0 && !prodLocIds.includes(targetLocId)) {
        conn.release();
        return res.status(400).json({ success: false, message: 'Product is not assigned to the selected location.' });
      }
    }

    const affectedLocIds = targetLocId ? [targetLocId] : prodLocIds;
    if (affectedLocIds.length === 0) {
      conn.release();
      return res.status(400).json({ success: false, message: 'Product is not assigned to any location.' });
    }

    const originTerminalId = resolveOriginTerminalId(req);
    const resultsByLoc = [];

    await conn.beginTransaction();
    for (const locId of affectedLocIds) {
      const [curRows] = await conn.execute(
        'SELECT COALESCE(track_stock, 0) AS track_stock FROM product_locations WHERE product_id = ? AND location_id = ? LIMIT 1 FOR UPDATE',
        [id, locId]
      );
      let isTracking = Number(curRows[0]?.track_stock) === 1;
      if (track_stock !== undefined && track_stock !== null) {
        isTracking = Boolean(track_stock);
      } else if (new_stock !== undefined && new_stock !== null && !isTracking) {
        isTracking = true;
      }

      const rec = await stockService.upsertStockRecord(conn, {
        businessId: effectiveBizId,
        locationId: locId,
        productId: id,
        variationId: null,
        stock: isTracking ? new_stock : undefined,
        adjustment: isTracking ? adjustment : undefined,
        trackStock: isTracking,
        terminalId: originTerminalId,
        userId: req.user?.id || null,
        notes: notes || (isTracking ? 'Manual adjustment' : 'Disabled stock tracking'),
      });
      resultsByLoc.push(rec);
    }
    await conn.commit();

    const syncTrack = await markProductUpdatedForAllTerminals(
      id,
      effectiveBizId,
      'updated',
      { excludeTerminalId: originTerminalId, locationIds: affectedLocIds }
    );
    const bId = syncTrack.businessId || effectiveBizId;
    const primaryRec = resultsByLoc[0];

    if (!primaryRec.track_stock) {
      if (bId && affectedLocIds.length > 0) {
        try {
          emitToBusiness(bId, 'stock.updated', {
            business_id: bId,
            location_id: affectedLocIds[0],
            location_ids: affectedLocIds,
            ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
            updates: [{
              product_id: parseInt(id, 10),
              stock: null,
              track_stock: false,
              stock_status: 'InStock',
            }],
          });
        } catch (_) { }
      }
      return res.status(200).json({
        success: true,
        message: 'Stock tracking disabled successfully.',
        product: {
          id: parseInt(id, 10),
          ...(targetLocId ? { location_id: targetLocId } : {}),
          stock: null,
          track_stock: false,
          stock_status: 'InStock',
        },
      });
    }

    if (bId && affectedLocIds.length > 0) {
      try {
        emitToBusiness(bId, 'stock.updated', {
          business_id: bId,
          location_id: affectedLocIds[0],
          location_ids: affectedLocIds,
          ...(originTerminalId ? { origin_terminal_id: originTerminalId } : {}),
          updates: [{
            product_id: parseInt(id, 10),
            stock: primaryRec.stock,
            track_stock: true,
            stock_status: primaryRec.stock_status,
          }],
        });
      } catch (_) { }
    }

    const updatedStockOvJoin = targetLocId
      ? {
          joinSql: 'LEFT JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
          params: [targetLocId],
        }
      : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
    const [updatedRows] = await db.execute(
      `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
         FROM products p
         ${updatedStockOvJoin.joinSql}
         LEFT JOIN categories c ON p.category_id = c.id
        WHERE p.id = ?`,
      [...updatedStockOvJoin.params, id]
    );
    const formatted = await formatProduct(updatedRows[0], { locationId: targetLocId || null });

    return res.status(200).json({
      success: true,
      message: 'Stock updated successfully.',
      product: formatted,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    console.error('adjustStock error:', error);
    return res.status(500).json({ success: false, message: error.message || 'Internal server error.' });
  } finally {
    conn.release();
  }
}

// ─────────────────────────────────────────
// GET /api/products/sync-status?terminal_id=5
// Check whether a terminal has pending product updates to synchronize
// ─────────────────────────────────────────
async function getProductSyncStatus(req, res) {
  try {
    const rawTermId = req.query.terminal_id ?? req.headers['x-terminal-id'];
    const tid = parseTerminalId(rawTermId);
    const explicitBizId = resolveExplicitBusinessId(req);

    if (!tid && !explicitBizId) {
      return res.status(400).json({
        success: false,
        message: 'Valid terminal_id or business_id is required.',
      });
    }

    const status = await getPendingSyncForTerminal(tid, explicitBizId, db, {
      locationId: req.locationId || null,
    });
    const effectiveBizId = status.business_id || explicitBizId;

    // Optimized Cash Register status query using idx_business_status (business_id, status)
    let cashRegister = {
      isOpen: false,
      status: 'Closed',
      shiftId: null,
    };

    if (effectiveBizId) {
      const shiftLocFilter = buildLocationFilterSql('location_id', req);
      const [shifts] = await db.execute(
        `SELECT id, shift_number, status, terminal_id, location_id,
                terminal_name, terminal_type, opened_at,
                opening_float, total_cash_sales, expected_cash
         FROM cash_shifts
         WHERE business_id = ?
           AND ${shiftLocFilter.clause}
           AND status = 'Open'
         ORDER BY opened_at DESC
         LIMIT 1`,
        [effectiveBizId, ...shiftLocFilter.params]
      );
      if (shifts.length > 0) {
        const s = shifts[0];
        cashRegister = {
          isOpen: true,
          status: 'Open',
          shiftId: s.id,
          shiftNumber: s.shift_number,
          terminalId: s.terminal_id,
          terminalName: s.terminal_name,
          terminalType: s.terminal_type,
          openedAt: s.opened_at,
          openingFloat: parseFloat(s.opening_float) || 0,
          totalCashSales: parseFloat(s.total_cash_sales) || 0,
          expectedCash: parseFloat(s.expected_cash) || 0,
        };
      }
    }

    return res.status(200).json({
      success: true,
      terminal_id: tid,
      business_id: effectiveBizId,
      sync_required: status.sync_required,
      pending_count: status.pending_count,
      pending_product_ids: status.pending_product_ids,
      pending_modifier_ids: status.pending_modifier_ids || [],
      pending_modifier_set_ids: status.pending_modifier_set_ids || [],
      message: status.sync_required
        ? 'Some products have been updated in the Admin Panel. Please synchronize the latest product information before proceeding.'
        : 'Products are up to date.',
      productSyncStatus: {
        status: 'success',
        sync_required: status.sync_required,
        pending_count: status.pending_count,
        pending_product_ids: status.pending_product_ids,
        pending_modifier_ids: status.pending_modifier_ids || [],
        pending_modifier_set_ids: status.pending_modifier_set_ids || [],
      },
      cashRegister: cashRegister,
      cash_register: cashRegister,
    });
  } catch (error) {
    console.error('getProductSyncStatus error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// GET /api/products/sync-delta?terminal_id=5
// Fetch ONLY newly added, updated, and deleted products/modifiers/sets pending for this terminal
// ─────────────────────────────────────────
async function getProductSyncDelta(req, res) {
  try {
    const rawTermId = req.query.terminal_id ?? req.headers['x-terminal-id'];
    const tid = parseTerminalId(rawTermId);
    const explicitBizId = resolveExplicitBusinessId(req);

    if (!tid && !explicitBizId) {
      return res.status(400).json({
        success: false,
        message: 'Valid terminal_id or business_id is required.',
      });
    }

    const delta = await getPendingDeltaForTerminal(tid, explicitBizId);
    const bizIdToFilter = explicitBizId || delta.business_id;
    const syncLocId =
      (req.locationId && Number.isFinite(Number(req.locationId)) ? Number(req.locationId) : null) ||
      (await resolveLocationForTerminal(tid));

    const upsertedProducts = [];
    const deletedSet = new Set(delta.deleted_product_ids);

    if (delta.upsert_product_ids.length > 0) {
      const placeholders = delta.upsert_product_ids.map(() => '?').join(', ');
      const deltaOvJoin = syncLocId
        ? {
            joinSql: 'INNER JOIN product_locations pl_ov ON pl_ov.product_id = p.id AND pl_ov.location_id = ?',
            params: [syncLocId],
          }
        : buildDefaultOverrideJoinSql('product_locations', 'product_id', 'p', 'pl_ov', req);
      let selectSql = `SELECT ${buildEffectiveProductSelectSql('p', 'pl_ov')}, c.name AS category_name
           FROM products p
           ${deltaOvJoin.joinSql}
           LEFT JOIN categories c ON p.category_id = c.id`;
      const selectParams = [...deltaOvJoin.params];
      selectSql += ` WHERE p.id IN (${placeholders})`;
      selectParams.push(...delta.upsert_product_ids);
      if (bizIdToFilter) {
        selectSql += ' AND p.business_id = ?';
        selectParams.push(bizIdToFilter);
      }
      selectSql += ' ORDER BY p.id ASC';

      const [rows] = await db.execute(selectSql, selectParams);

      const formattedBatch = await Promise.all(
        rows.map((row) =>
          formatProduct(row, {
            skipModifierSets: true,
            skipVariations: true,
            locationId: syncLocId || null,
          })
        )
      );
      await attachModifierSetsToFormattedProducts(db, bizIdToFilter, formattedBatch, {
        locationId: syncLocId,
      });
      await attachVariationsToProducts(db, bizIdToFilter, formattedBatch, {
        locationId: syncLocId || null,
      });

      const foundIds = new Set();
      for (const formatted of formattedBatch) {
        upsertedProducts.push(formatted);
        foundIds.add(parseInt(formatted.id, 10));
      }

      // If a tracked created/updated product was deleted or unassigned from this
      // terminal's location, move it into deleted_product_ids so POS deletes it too.
      for (const pid of delta.upsert_product_ids) {
        if (!foundIds.has(pid)) {
          deletedSet.add(pid);
        }
      }
    }

    // Fetch upserted modifiers
    let upsertedModifiers = [];
    const deletedModSet = new Set(delta.deleted_modifier_ids || []);
    if ((delta.upsert_modifier_ids || []).length > 0 && bizIdToFilter) {
      upsertedModifiers = await fetchModifiersForBusiness(db, bizIdToFilter, {
        ids: delta.upsert_modifier_ids,
        ...(syncLocId ? { locationId: syncLocId } : {}),
      });
      const foundModIds = new Set(upsertedModifiers.map((m) => m.id));
      for (const mid of delta.upsert_modifier_ids) {
        if (!foundModIds.has(mid)) {
          deletedModSet.add(mid);
        }
      }
    }

    // Fetch upserted modifier sets (with product_ids & modifier_ids mappings)
    let upsertedModifierSets = [];
    const deletedSetIds = new Set(delta.deleted_modifier_set_ids || []);
    if ((delta.upsert_modifier_set_ids || []).length > 0 && bizIdToFilter) {
      upsertedModifierSets = await fetchModifierSetsForBusiness(db, bizIdToFilter, {
        ids: delta.upsert_modifier_set_ids,
        ...(syncLocId ? { locationId: syncLocId } : {}),
      });
      const foundSetIds = new Set(upsertedModifierSets.map((s) => s.id));
      for (const sid of delta.upsert_modifier_set_ids) {
        if (!foundSetIds.has(sid)) {
          deletedSetIds.add(sid);
        }
      }
    }

    const deletedProductIds = Array.from(deletedSet);
    const deletedModifierIds = Array.from(deletedModSet);
    const deletedModifierSetIds = Array.from(deletedSetIds);

    const hasChanges =
      upsertedProducts.length > 0 ||
      deletedProductIds.length > 0 ||
      delta.all_product_ids.length > 0 ||
      upsertedModifiers.length > 0 ||
      deletedModifierIds.length > 0 ||
      (delta.all_modifier_ids || []).length > 0 ||
      upsertedModifierSets.length > 0 ||
      deletedModifierSetIds.length > 0 ||
      (delta.all_modifier_set_ids || []).length > 0;

    let categories = [];
    if (upsertedProducts.length > 0 || deletedProductIds.length > 0 || delta.all_product_ids.length > 0) {
      const catLocFilter = buildJunctionLocationFilterSql('category_locations', 'category_id', 'c', req);
      const catParams = [];
      let catSql;
      if (syncLocId) {
        catSql = `SELECT c.id, c.business_id, c.name, c.description,
                         COALESCE(cl_ov.status, 'Active') AS status,
                         COALESCE(cl_ov.display_order, 0) AS display_order,
                         c.created_at, COALESCE(cl_ov.updated_at, c.updated_at) AS updated_at
                    FROM categories c
                    INNER JOIN category_locations cl_ov ON cl_ov.category_id = c.id AND cl_ov.location_id = ?
                   WHERE c.business_id = ?
                   ORDER BY COALESCE(cl_ov.display_order, 0) ASC, c.id ASC`;
        catParams.push(syncLocId, bizIdToFilter);
      } else {
        const catOvJoin = buildDefaultOverrideJoinSql('category_locations', 'category_id', 'c', 'cl_ov', req);
        catSql = `SELECT c.id, c.business_id, c.name, c.description,
                         COALESCE(cl_ov.status, 'Active') AS status,
                         COALESCE(cl_ov.display_order, 0) AS display_order,
                         c.created_at, COALESCE(cl_ov.updated_at, c.updated_at) AS updated_at
                    FROM categories c
                    ${catOvJoin.joinSql}
                   WHERE c.business_id = ? AND ${catLocFilter.clause}
                   ORDER BY COALESCE(cl_ov.display_order, 0) ASC, c.id ASC`;
        catParams.push(...catOvJoin.params, bizIdToFilter, ...catLocFilter.params);
      }
      const [catRows] = await db.execute(catSql, catParams);
      categories = catRows;
    }

    return res.status(200).json({
      success: true,
      terminal_id: tid,
      has_changes: hasChanges,
      server_time: delta.server_time,
      upserted_products: upsertedProducts,
      deleted_product_ids: deletedProductIds,
      synced_product_ids: delta.all_product_ids,
      upserted_modifiers: upsertedModifiers,
      deleted_modifier_ids: deletedModifierIds,
      synced_modifier_ids: delta.all_modifier_ids || [],
      upserted_modifier_sets: upsertedModifierSets,
      deleted_modifier_set_ids: deletedModifierSetIds,
      synced_modifier_set_ids: delta.all_modifier_set_ids || [],
      categories,
    });
  } catch (error) {
    console.error('getProductSyncDelta error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
}

// ─────────────────────────────────────────
// POST /api/products/sync-ack
// Confirm that a terminal fetched the Product/Modifier API AND updated local SQLite;
// removes ONLY this terminal's ID from product_sync_tracking.
// ─────────────────────────────────────────
async function acknowledgeProductSync(req, res) {
  try {
    const rawTermId = req.body?.terminal_id ?? req.query.terminal_id ?? req.headers['x-terminal-id'];
    const tid = parseTerminalId(rawTermId);
    const explicitBizId = resolveExplicitBusinessId(req);

    if (!tid && !explicitBizId) {
      return res.status(400).json({
        success: false,
        message: 'Valid terminal_id or business_id is required.',
      });
    }

    const productIds = Array.isArray(req.body?.product_ids) ? req.body.product_ids : null;
    const modifierIds = Array.isArray(req.body?.modifier_ids) ? req.body.modifier_ids : null;
    const modifierSetIds = Array.isArray(req.body?.modifier_set_ids) ? req.body.modifier_set_ids : null;
    const syncedBefore = req.body?.synced_before || null;

    const result = await acknowledgeTerminalSync(tid, explicitBizId, {
      productIds,
      modifierIds,
      modifierSetIds,
      syncedBefore,
    });
    if (!result.success) {
      return res.status(500).json({
        success: false,
        message: result.message || 'Failed to acknowledge product sync.',
      });
    }

    return res.status(200).json({
      success: true,
      terminal_id: tid,
      business_id: result.business_id,
      cleared_count: result.cleared_count,
      sync_required: false,
      message: 'Terminal product synchronization confirmed.',
    });
  } catch (error) {
  console.error('acknowledgeProductSync error:', error);
  return res.status(500).json({ success: false, message: 'Internal server error.' });
}
}

// ─────────────────────────────────────────
// GET /api/products/excel/template?rows=100
// Download customizable Excel template
// ─────────────────────────────────────────
async function downloadExcelTemplate(req, res) {
  try {
    const rawRows = String(req.query?.rows ?? '').trim();
    if (!/^\d+$/.test(rawRows)) {
      return res.status(400).json({
        success: false,
        message: 'Row count must be a positive whole number.',
      });
    }
    const rowCount = parseInt(rawRows, 10);
    const buffer = generateTemplateWorkbookBuffer(rowCount);
    const filename = `product_upload_template_${rowCount}_rows.xlsx`;

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${filename}"`
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(buffer);
  } catch (error) {
    if (error && error.statusCode === 400) {
      return res.status(400).json({ success: false, message: error.message });
    }
    console.error('downloadExcelTemplate error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

// ─────────────────────────────────────────
// POST /api/products/excel/validate
// Parse uploaded .xlsx/.xls file and validate without inserting
// ─────────────────────────────────────────
async function validateExcelUpload(req, res) {
  try {
    const businessId = resolveExplicitBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required.',
      });
    }
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: 'Please select an Excel file (.xlsx or .xls).',
      });
    }

    const defaultLocationIds = parseLocationIds(req.body?.location_ids ?? req.query?.location_ids);
    const fallbackLocs = defaultLocationIds.length > 0
      ? defaultLocationIds
      : (req.locationId ? [req.locationId] : (req.allowedLocationIds ? [req.allowedLocationIds[0]] : []));

    const rawRows = parseExcelBufferToRawRows(req.file.buffer, req.file.originalname);
    const validation = await validateExcelRowsForBusiness({
      businessId,
      rawRows,
      defaultLocationIds: fallbackLocs,
      allowedLocationIds: req.allowedLocationIds || null,
    });

    return res.status(200).json({
      success: true,
      business_id: businessId,
      file_name: req.file.originalname || 'upload.xlsx',
      total_records: validation.total_records,
      valid_records: validation.valid_records,
      invalid_records: validation.invalid_records,
      skipped_records: validation.skipped_records,
      category_errors: validation.category_errors,
      rows: validation.rows.map(toPublicPreviewRow),
    });
  } catch (error) {
    if (error && error.statusCode >= 400 && error.statusCode < 500) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error('validateExcelUpload error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

// ─────────────────────────────────────────
// POST /api/products/excel/import
// Re-validate and batch-insert valid Excel product rows
// ─────────────────────────────────────────
async function importExcelProducts(req, res) {
  try {
    const businessId = resolveExplicitBusinessId(req);
    if (!businessId) {
      return res.status(400).json({
        success: false,
        message: 'business_id is required for Excel product import.',
      });
    }

    let rawRows = null;
    if (req.file && req.file.buffer) {
      rawRows = parseExcelBufferToRawRows(req.file.buffer, req.file.originalname);
    } else if (Array.isArray(req.body?.rows)) {
      rawRows = req.body.rows;
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Please upload a valid Excel file (.xlsx or .xls) with product records.',
      });
    }

    const defaultLocationIds = parseLocationIds(req.body?.location_ids ?? req.query?.location_ids);
    const fallbackLocs = defaultLocationIds.length > 0
      ? defaultLocationIds
      : (req.locationId ? [req.locationId] : (req.allowedLocationIds ? [req.allowedLocationIds[0]] : []));

    const originTerminalId = resolveOriginTerminalId(req);
    const outcome = await importValidatedExcelRows({
      businessId,
      rawRows,
      userId: req.user?.id || null,
      originTerminalId,
      defaultLocationIds: fallbackLocs,
      allowedLocationIds: req.allowedLocationIds || null,
    });

    return res.status(200).json({
      success: true,
      message: `${outcome.imported_count} product(s) imported, ${outcome.failed_count} failed, ${outcome.skipped_count} skipped.`,
      summary: {
        total_records: outcome.total_records,
        imported_count: outcome.imported_count,
        failed_count: outcome.failed_count,
        skipped_count: outcome.skipped_count,
      },
      total_records: outcome.total_records,
      imported_count: outcome.imported_count,
      failed_count: outcome.failed_count,
      skipped_count: outcome.skipped_count,
      imported_ids: outcome.imported_ids,
      category_errors: outcome.category_errors,
      failed_rows: outcome.failed_rows,
      skipped_rows: outcome.skipped_rows,
    });
  } catch (error) {
    if (error && error.statusCode >= 400 && error.statusCode < 500) {
      return res.status(error.statusCode).json({
        success: false,
        message: error.message,
      });
    }
    console.error('importExcelProducts error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

// ─────────────────────────────────────────
// POST /api/products/excel/errors-export
// Download failed Excel records with Error Message column
// ─────────────────────────────────────────
async function exportFailedExcelRows(req, res) {
  try {
    const failedRows = Array.isArray(req.body?.failed_rows) ? req.body.failed_rows : [];
    if (failedRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No failed records provided to export.',
      });
    }

    const buffer = generateFailedRowsWorkbookBuffer(failedRows);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="failed_products_errors.xlsx"'
    );
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).send(buffer);
  } catch (error) {
    console.error('exportFailedExcelRows error:', error);
    return res.status(500).json({
      success: false,
      message: 'Something went wrong. Please check the internet connection and try again.',
    });
  }
}

module.exports = {
  addProduct,
  bulkAddProducts,
  downloadExcelTemplate,
  validateExcelUpload,
  importExcelProducts,
  exportFailedExcelRows,
  getProducts,
  getProductById,
  getProductByBarcode,
  updateProduct,
  updateStockStatus,
  adjustStock,
  deleteProduct,
  getProductSyncStatus,
  getProductSyncDelta,
  acknowledgeProductSync,
};
