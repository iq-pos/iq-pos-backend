const db = require('../config/db');
const {
  buildDefaultOverrideJoinSql,
  getDefaultLocationForBusiness,
} = require('./locationValidator');

const VARIATION_OVERRIDE_COLS = ['price', 'track_stock', 'stock_status', 'status'];

function normalizeCode(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  return trimmed === '' ? null : trimmed;
}

function parseBoolFlag(val, fallback = false) {
  if (val === undefined || val === null) return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'yes', 'on', 'enabled', 'enable'].includes(s)) return true;
  if (['false', '0', 'no', 'off', 'disabled', 'disable'].includes(s)) return false;
  return fallback;
}

function normalizeStockStatus(raw, trackStock = false, stock = 0) {
  const s = String(raw || '').trim();
  if (s === 'OutOfStock' || s === 'Out of Stock') return 'OutOfStock';
  if (trackStock && stock <= 0) return 'OutOfStock';
  return 'InStock';
}

function sanitizeCode39Token(raw, maxLen = 4) {
  const cleaned = String(raw || '')
    .toUpperCase()
    .replace(/[^A-Z0-9-]+/g, '')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'V';
  return cleaned.slice(0, maxLen);
}

/**
 * Deterministically builds `(variation_key, combination_label)` sorted by attribute display_order then attribute_id.
 */
function buildVariationKeyAndLabel(optionEntries = [], attrOrderMap = new Map()) {
  const clean = (optionEntries || [])
    .map((o) => ({
      attribute_id: parseInt(o.attribute_id, 10),
      option_id: parseInt(o.option_id, 10),
      attribute_name: String(o.attribute_name || '').trim(),
      option_name: String(o.option_name || '').trim(),
      color_hex: o.color_hex || null,
      display_order: attrOrderMap.has(parseInt(o.attribute_id, 10))
        ? attrOrderMap.get(parseInt(o.attribute_id, 10))
        : Number(o.attr_display_order ?? o.display_order ?? 0),
    }))
    .filter((o) => Number.isFinite(o.attribute_id) && o.attribute_id > 0 && Number.isFinite(o.option_id) && o.option_id > 0);

  // Deduplicate by attribute_id
  const byAttr = new Map();
  for (const item of clean) {
    byAttr.set(item.attribute_id, item);
  }

  const orderedForDisplay = Array.from(byAttr.values()).sort((a, b) =>
    a.display_order !== b.display_order ? a.display_order - b.display_order : a.attribute_id - b.attribute_id
  );
  const orderedForKey = Array.from(byAttr.values()).sort((a, b) => a.attribute_id - b.attribute_id);

  const variationKey = orderedForKey.map((o) => `${o.attribute_id}:${o.option_id}`).join('|');
  const combinationLabel = orderedForDisplay.map((o) => o.option_name || `#${o.option_id}`).join(' - ');

  return {
    variationKey,
    combinationLabel,
    orderedOptions: orderedForDisplay,
  };
}

/**
 * Checks business-scoped uniqueness across BOTH `products` (`sku`, `barcode`) and
 * `product_variations` (`sku`, `barcode`), plus in-batch duplicates.
 */
async function assertUniqueProductAndVariationCodes(
  conn,
  businessId,
  {
    sku = null,
    barcode = null,
    excludeProductId = null,
    excludeVariationId = null,
    batchSkus = null,
    batchBarcodes = null,
  } = {}
) {
  const normSku = normalizeCode(sku);
  const normBarcode = normalizeCode(barcode);
  const bId = String(businessId || '').trim();

  const checkOneCode = async (code, kindLabel, batchSet) => {
    if (!code) return null;
    const keyLower = code.toLowerCase();

    if (batchSet && batchSet.has(keyLower)) {
      return `Duplicate ${kindLabel} "${code}" in the same variation batch. Every variation needs a unique code.`;
    }

    // 1. Check `products` (`sku` or `barcode`)
    let prodSql = 'SELECT id, name, sku, barcode FROM products WHERE business_id = ? AND (LOWER(sku) = LOWER(?) OR LOWER(barcode) = LOWER(?))';
    const prodParams = [bId, code, code];
    if (excludeProductId) {
      prodSql += ' AND id <> ?';
      prodParams.push(excludeProductId);
    }
    prodSql += ' LIMIT 1';
    const [prodClash] = await conn.execute(prodSql, prodParams);
    if (prodClash.length > 0) {
      return `${kindLabel} "${code}" is already assigned to product "${prodClash[0].name}".`;
    }

    // 2. Check `product_variations` (`sku` or `barcode`)
    let varSql = `
      SELECT pv.id, pv.combination_label, p.name AS product_name
      FROM product_variations pv
      JOIN products p ON pv.product_id = p.id
      WHERE pv.business_id = ? AND pv.is_deleted = 0
        AND (LOWER(pv.sku) = LOWER(?) OR LOWER(pv.barcode) = LOWER(?))
    `;
    const varParams = [bId, code, code];
    if (excludeVariationId) {
      varSql += ' AND pv.id <> ?';
      varParams.push(excludeVariationId);
    }
    varSql += ' LIMIT 1';
    const [varClash] = await conn.execute(varSql, varParams);
    if (varClash.length > 0) {
      const c = varClash[0];
      return `${kindLabel} "${code}" is already used by "${c.product_name} (${c.combination_label})".`;
    }

    return null;
  };

  const skuErr = await checkOneCode(normSku, 'SKU', batchSkus);
  if (skuErr) return { ok: false, status: 409, message: skuErr };

  const barcodeErr = await checkOneCode(normBarcode, 'Barcode', batchBarcodes);
  if (barcodeErr) return { ok: false, status: 409, message: barcodeErr };

  if (batchSkus && normSku) batchSkus.add(normSku.toLowerCase());
  if (batchBarcodes && normBarcode) batchBarcodes.add(normBarcode.toLowerCase());
  // Prevent another row's SKU matching this row's Barcode (if distinct fields share values across rows)
  if (batchSkus && normBarcode) batchSkus.add(normBarcode.toLowerCase());
  if (batchBarcodes && normSku) batchBarcodes.add(normSku.toLowerCase());

  return { ok: true, sku: normSku, barcode: normBarcode };
}

/**
 * Generates Code-39-safe unique SKU & Barcode strings for proposed combinations.
 */
async function generateUniqueVariationCodes(conn, businessId, productId = null, combinations = []) {
  const bId = String(businessId || '').trim();
  let productName = 'PRD';
  if (productId) {
    const [pRows] = await conn.execute('SELECT name FROM products WHERE id = ? AND business_id = ? LIMIT 1', [
      productId,
      bId,
    ]);
    if (pRows.length > 0) productName = pRows[0].name || 'PRD';
  }

  const [existingProd] = await conn.execute(
    'SELECT sku, barcode FROM products WHERE business_id = ?',
    [bId]
  );
  const [existingVar] = await conn.execute(
    'SELECT sku, barcode FROM product_variations WHERE business_id = ? AND is_deleted = 0',
    [bId]
  );

  const used = new Set();
  for (const r of [...existingProd, ...existingVar]) {
    if (r.sku) used.add(String(r.sku).trim().toUpperCase());
    if (r.barcode) used.add(String(r.barcode).trim().toUpperCase());
  }

  const baseToken = sanitizeCode39Token(productName, 4);
  const idSuffix = productId ? String(productId) : String(Math.floor(100 + Math.random() * 899));

  return (combinations || []).map((combo, idx) => {
    const existingSku = normalizeCode(combo?.sku);
    const existingBarcode = normalizeCode(combo?.barcode);

    let sku = existingSku;
    if (!sku) {
      const optTokens = (combo?.options || [])
        .map((o) => sanitizeCode39Token(o.option_name || o.name || '', 3))
        .join('-');
      const stem = `${baseToken}${idSuffix}-${optTokens || `V${idx + 1}`}`.slice(0, 24);
      let candidate = stem;
      let seq = 1;
      while (used.has(candidate.toUpperCase())) {
        seq += 1;
        candidate = `${stem}-${seq}`;
      }
      sku = candidate;
      used.add(sku.toUpperCase());
    }

    let barcode = existingBarcode;
    if (!barcode) {
      // Code-39 safe numeric-prefix barcode that stays unique per combination
      const numStem = `PV${idSuffix.padStart(4, '0')}`;
      let seq = idx + 1;
      let candidate = `${numStem}${String(seq).padStart(4, '0')}`;
      while (used.has(candidate.toUpperCase())) {
        seq += 1;
        candidate = `${numStem}${String(seq).padStart(4, '0')}`;
      }
      barcode = candidate;
      used.add(barcode.toUpperCase());
    }

    return {
      variation_key: combo?.variation_key || null,
      sku,
      barcode,
    };
  });
}

async function saveProductVariationsTransactional(
  conn,
  {
    businessId,
    productId,
    locationId = null,
    targetLocationIds = [],
    attributes = [],
    variations = [],
    replaceAll = true,
    actorUserId = null,
    terminalId = null,
    preserveOtherLocations = true,
  }
) {
  const bId = String(businessId || '').trim();
  const pId = parseInt(productId, 10);
  const locIdNum = locationId && Number.isFinite(Number(locationId)) ? Number(locationId) : null;

  // Determine branch locations where product exists
  const [prodLocRows] = await conn.execute(
    'SELECT location_id, price, status FROM product_locations WHERE product_id = ? ORDER BY location_id ASC',
    [pId]
  );
  const existingProdLocIds = prodLocRows.map((r) => Number(r.location_id));
  const mergedLocIds = Array.from(
    new Set([
      ...existingProdLocIds,
      ...(Array.isArray(targetLocationIds) ? targetLocationIds.map(Number).filter((n) => n > 0) : []),
      ...(locIdNum ? [locIdNum] : []),
    ])
  );

  let effectiveWriteLocs = mergedLocIds;
  if (locIdNum && preserveOtherLocations) {
    // Update explicit locIdNum + initialize any branches that don't yet have this variation
    effectiveWriteLocs = mergedLocIds;
  }

  // Empty variations clears has_variations if replaceAll
  const cleanIncomingVars = Array.isArray(variations) ? variations : [];
  if (cleanIncomingVars.length === 0 && replaceAll) {
    const [curVars] = await conn.execute(
      'SELECT id FROM product_variations WHERE product_id = ? AND business_id = ?',
      [pId, bId]
    );
    for (const cv of curVars) {
      await removeOrArchiveVariation(conn, pId, bId, cv.id);
    }
    await conn.execute('DELETE FROM product_variation_attributes WHERE product_id = ? AND business_id = ?', [pId, bId]);
    await conn.execute('UPDATE products SET has_variations = 0, updated_at = NOW() WHERE id = ?', [pId]);
    return { variations: [], affectedLocationIds: mergedLocIds };
  }

  // Load authoritative attribute & option dictionaries for this business
  const [attrRows] = await conn.execute(
    'SELECT id, name, display_order FROM variation_attributes WHERE business_id = ? AND is_deleted = 0',
    [bId]
  );
  const attrById = new Map(attrRows.map((r) => [Number(r.id), r]));

  const [optRows] = await conn.execute(
    `SELECT vo.id, vo.attribute_id, vo.name, vo.color_hex, vo.display_order
     FROM variation_options vo
     WHERE vo.business_id = ? AND vo.is_deleted = 0`,
    [bId]
  );
  const optById = new Map(optRows.map((r) => [Number(r.id), r]));

  // Derive attribute list + ordering
  const attrOrderMap = new Map();
  const orderedAttrIds = [];
  (Array.isArray(attributes) ? attributes : []).forEach((a, idx) => {
    const aId = parseInt(a?.attribute_id ?? a?.id ?? a, 10);
    if (Number.isFinite(aId) && aId > 0 && attrById.has(aId) && !attrOrderMap.has(aId)) {
      const order = a?.display_order != null ? parseInt(a.display_order, 10) : idx;
      attrOrderMap.set(aId, Number.isFinite(order) ? order : idx);
      orderedAttrIds.push(aId);
    }
  });

  // Also ensure any attribute referenced in variations is bound
  for (const v of cleanIncomingVars) {
    for (const o of v?.options || []) {
      const oId = parseInt(o?.option_id ?? o?.id, 10);
      const optRow = optById.get(oId);
      const aId = parseInt(o?.attribute_id ?? optRow?.attribute_id, 10);
      if (Number.isFinite(aId) && aId > 0 && attrById.has(aId) && !attrOrderMap.has(aId)) {
        attrOrderMap.set(aId, attrOrderMap.size);
        orderedAttrIds.push(aId);
      }
    }
  }

  if (orderedAttrIds.length === 0) {
    throw Object.assign(new Error('Select at least one variation attribute and option.'), { status: 400 });
  }

  // Sync product_variation_attributes
  await conn.execute('DELETE FROM product_variation_attributes WHERE product_id = ? AND business_id = ?', [pId, bId]);
  for (const aId of orderedAttrIds) {
    await conn.execute(
      `INSERT INTO product_variation_attributes (business_id, product_id, attribute_id, display_order)
       VALUES (?, ?, ?, ?)`,
      [bId, pId, aId, attrOrderMap.get(aId) ?? 0]
    );
  }

  // Load existing rows on product (including soft-deleted for key reactivation)
  const [existingRows] = await conn.execute(
    'SELECT id, variation_key, is_deleted FROM product_variations WHERE product_id = ? AND business_id = ?',
    [pId, bId]
  );
  const existingById = new Map(existingRows.map((r) => [Number(r.id), r]));
  const existingByKey = new Map(existingRows.map((r) => [String(r.variation_key), r]));

  const keptVariationIds = new Set();
  const batchSkus = new Set();
  const batchBarcodes = new Set();
  const batchKeys = new Set();

  for (let i = 0; i < cleanIncomingVars.length; i += 1) {
    const v = cleanIncomingVars[i];
    const resolvedOpts = [];
    for (const rawOpt of v?.options || []) {
      const optId = parseInt(rawOpt?.option_id ?? rawOpt?.id, 10);
      const optRow = optById.get(optId);
      if (!optRow) {
        throw Object.assign(new Error(`Invalid variation option ID: ${optId}`), { status: 400 });
      }
      const attrId = Number(optRow.attribute_id);
      const attrRow = attrById.get(attrId);
      if (!attrRow) {
        throw Object.assign(new Error(`Invalid variation attribute ID: ${attrId}`), { status: 400 });
      }
      resolvedOpts.push({
        attribute_id: attrId,
        option_id: optId,
        attribute_name: attrRow.name,
        option_name: optRow.name,
        color_hex: optRow.color_hex || null,
        display_order: attrOrderMap.get(attrId) ?? 0,
      });
    }

    if (resolvedOpts.length === 0) {
      throw Object.assign(new Error('Each product variation combination must include at least one option.'), { status: 400 });
    }

    const { variationKey, combinationLabel, orderedOptions } = buildVariationKeyAndLabel(
      resolvedOpts,
      attrOrderMap
    );

    if (batchKeys.has(variationKey)) {
      throw Object.assign(
        new Error(`Duplicate variation combination "${combinationLabel}" in payload.`),
        { status: 409 }
      );
    }
    batchKeys.add(variationKey);

    // Match existing record by id or canonical variation_key
    let existingRec = null;
    const reqVarId = v?.id != null ? parseInt(v.id, 10) : null;
    if (reqVarId && existingById.has(reqVarId)) {
      existingRec = existingById.get(reqVarId);
    } else if (existingByKey.has(variationKey)) {
      existingRec = existingByKey.get(variationKey);
    }

    const codeCheck = await assertUniqueProductAndVariationCodes(conn, bId, {
      sku: v?.sku,
      barcode: v?.barcode,
      excludeVariationId: existingRec ? Number(existingRec.id) : null,
      batchSkus,
      batchBarcodes,
    });
    if (!codeCheck.ok) {
      throw Object.assign(new Error(codeCheck.message), { status: codeCheck.status || 409 });
    }

    const isDefault = Boolean(v?.is_default) ? 1 : 0;
    const imgUrl = normalizeCode(v?.image_url);
    let varId;

    if (existingRec) {
      varId = Number(existingRec.id);
      await conn.execute(
        `UPDATE product_variations
         SET variation_key = ?, combination_label = ?, sku = ?, barcode = ?,
             image_url = ?, is_default = ?, is_deleted = 0, updated_at = NOW()
         WHERE id = ?`,
        [variationKey, combinationLabel, codeCheck.sku, codeCheck.barcode, imgUrl, isDefault, varId]
      );
    } else {
      const [ins] = await conn.execute(
        `INSERT INTO product_variations
           (business_id, product_id, variation_key, combination_label, sku, barcode, image_url, is_default, is_deleted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`,
        [bId, pId, variationKey, combinationLabel, codeCheck.sku, codeCheck.barcode, imgUrl, isDefault]
      );
      varId = Number(ins.insertId);
    }
    keptVariationIds.add(varId);

    // Replace product_variation_options for this variation
    await conn.execute('DELETE FROM product_variation_options WHERE variation_id = ?', [varId]);
    for (const opt of orderedOptions) {
      await conn.execute(
        `INSERT INTO product_variation_options (business_id, variation_id, attribute_id, option_id)
         VALUES (?, ?, ?, ?)`,
        [bId, varId, opt.attribute_id, opt.option_id]
      );
    }

    // Upsert product_variation_locations (`track_stock` / `price` / `status` config only)
    // Mutable stock quantity lives exclusively in `stocks` table.
    const priceVal = Number.isFinite(Number(v?.price)) ? Math.max(0, Number(v.price)) : 0;
    const trackBool = parseBoolFlag(v?.track_stock, false);
    const hasTopExplicitStock =
      v?.stock !== undefined && v?.stock !== null && String(v.stock).trim() !== '';
    const stockVal = hasTopExplicitStock ? Math.max(0, parseInt(v.stock, 10) || 0) : 0;
    const stockStatusVal = normalizeStockStatus(v?.stock_status, trackBool, stockVal);
    const statusVal = String(v?.status || 'Active').trim() === 'Inactive' ? 'Inactive' : 'Active';

    const overrideByLoc = new Map();
    if (Array.isArray(v?.location_overrides)) {
      for (const ov of v.location_overrides) {
        const lId = parseInt(ov?.location_id, 10);
        if (Number.isFinite(lId) && lId > 0) overrideByLoc.set(lId, ov);
      }
    }

    for (const targetLocId of effectiveWriteLocs) {
      const [existingLocRows] = await conn.execute(
        'SELECT id, track_stock FROM product_variation_locations WHERE variation_id = ? AND location_id = ? LIMIT 1',
        [varId, targetLocId]
      );
      const ov = overrideByLoc.get(targetLocId);
      const hasOv = Boolean(ov);
      const isPrimaryTarget = !locIdNum || Number(targetLocId) === Number(locIdNum);

      if (existingLocRows.length > 0 && !hasOv && !isPrimaryTarget && preserveOtherLocations) {
        // Keep untouched location override intact
        continue;
      }

      const lPrice = hasOv && ov.price !== undefined ? Math.max(0, Number(ov.price) || 0) : priceVal;
      const lTrack = hasOv && ov.track_stock !== undefined ? parseBoolFlag(ov.track_stock, false) : trackBool;
      const hasExplicitOvStock =
        hasOv && ov.stock !== undefined && ov.stock !== null && String(ov.stock).trim() !== '';
      const explicitStockProvided = hasExplicitOvStock || (!hasOv && hasTopExplicitStock);
      const lStock = explicitStockProvided
        ? Math.max(0, parseInt(hasExplicitOvStock ? ov.stock : stockVal, 10) || 0)
        : null;
      const lStockStatus = normalizeStockStatus(
        hasOv && ov.stock_status !== undefined ? ov.stock_status : stockStatusVal,
        lTrack,
        lStock ?? 0
      );
      const lStatus =
        String((hasOv && ov.status !== undefined ? ov.status : statusVal) || 'Active').trim() === 'Inactive'
          ? 'Inactive'
          : 'Active';

      if (existingLocRows.length > 0) {
        const prevRow = existingLocRows[0];
        await conn.execute(
          `UPDATE product_variation_locations
           SET price = ?, track_stock = ?, stock_status = ?, status = ?, updated_at = NOW()
           WHERE id = ?`,
          [lPrice, lTrack ? 1 : 0, lStockStatus, lStatus, prevRow.id]
        );
      } else {
        await conn.execute(
          `INSERT INTO product_variation_locations
             (business_id, product_id, variation_id, location_id, price, track_stock, stock_status, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [bId, pId, varId, targetLocId, lPrice, lTrack ? 1 : 0, lStockStatus, lStatus]
        );
      }

      if (lTrack && lStock !== null) {
        const [stRows] = await conn.execute(
          `SELECT id, stock FROM stocks
           WHERE business_id = ? AND location_id = ? AND product_id = ? AND variation_scope_id = ?
           LIMIT 1 FOR UPDATE`,
          [bId, targetLocId, pId, varId]
        );
        const existingSt = stRows[0] || null;
        const prevStock = existingSt ? Number(existingSt.stock) : 0;
        if (!existingSt) {
          if (lStock > 0) {
            await conn.execute(
              `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
               VALUES (?, ?, ?, ?, ?)
               ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
              [bId, targetLocId, pId, varId, lStock]
            );
            await conn.execute(
              `INSERT INTO stock_movements
                 (business_id, location_id, product_id, variation_id, terminal_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
               VALUES (?, ?, ?, ?, ?, ?, 'Initial', ?, 0, ?, ?)`,
              [bId, targetLocId, pId, varId, terminalId ?? null, actorUserId ?? null, lStock, lStock, `Initial stock for ${combinationLabel}`]
            );
          }
        } else if (prevStock !== lStock) {
          await conn.execute('UPDATE stocks SET stock = ?, updated_at = NOW() WHERE id = ?', [
            lStock,
            existingSt.id,
          ]);
          await conn.execute(
            `INSERT INTO stock_movements
               (business_id, location_id, product_id, variation_id, terminal_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
             VALUES (?, ?, ?, ?, ?, ?, 'Adjustment', ?, ?, ?, ?)`,
            [bId, targetLocId, pId, varId, terminalId ?? null, actorUserId ?? null, lStock - prevStock, prevStock, lStock, `Updated stock for ${combinationLabel}`]
          );
        }
      }
    }
  }

  // Remove or archive omitted variations
  if (replaceAll) {
    for (const ex of existingRows) {
      const exId = Number(ex.id);
      if (!keptVariationIds.has(exId)) {
        await removeOrArchiveVariation(conn, pId, bId, exId);
      }
    }
  }

  await conn.execute('UPDATE products SET has_variations = ?, updated_at = NOW() WHERE id = ?', [
    keptVariationIds.size > 0 ? 1 : 0,
    pId,
  ]);

  return {
    keptVariationIds: Array.from(keptVariationIds),
    affectedLocationIds: mergedLocIds,
  };
}

async function removeOrArchiveVariation(conn, productId, businessId, variationId) {
  const [[oiRef]] = await conn.execute(
    'SELECT COUNT(*) AS cnt FROM order_items WHERE variation_id = ? LIMIT 1',
    [variationId]
  );
  const [[smRef]] = await conn.execute(
    'SELECT COUNT(*) AS cnt FROM stock_movements WHERE variation_id = ? LIMIT 1',
    [variationId]
  );
  const hasHistory = Number(oiRef?.cnt || 0) > 0 || Number(smRef?.cnt || 0) > 0;
  if (hasHistory) {
    // Release unique SKU/barcode while preserving immutable ID for order/movement history
    await conn.execute(
      `UPDATE product_variations
       SET is_deleted = 1, sku = NULL, barcode = NULL, updated_at = NOW()
       WHERE id = ? AND product_id = ? AND business_id = ?`,
      [variationId, productId, businessId]
    );
  } else {
    await conn.execute(
      'DELETE FROM product_variations WHERE id = ? AND product_id = ? AND business_id = ?',
      [variationId, productId, businessId]
    );
  }
}

/**
 * Batch-hydrates `variation_attributes`, `variations`, and `variation_count` onto `products`.
 */
async function attachVariationsToProducts(
  runner,
  businessId,
  products = [],
  { locationId = null, allowedLocationIds = null, includeLocationOverrides = false, activeOnly = false } = {}
) {
  const list = Array.isArray(products) ? products : [];
  if (list.length === 0) return list;

  const productIds = Array.from(
    new Set(list.map((p) => parseInt(p?.id, 10)).filter((id) => Number.isFinite(id) && id > 0))
  );
  if (productIds.length === 0) return list;

  const placeholders = productIds.map(() => '?').join(', ');
  const bId = String(businessId || list[0]?.business_id || '').trim();

  // 1. Load product variation attributes
  const pvaSql = `
    SELECT pva.product_id, pva.attribute_id, pva.display_order,
           va.name AS attribute_name, va.status AS attribute_status
    FROM product_variation_attributes pva
    JOIN variation_attributes va ON pva.attribute_id = va.id
    WHERE pva.product_id IN (${placeholders}) AND va.is_deleted = 0
      ${bId ? 'AND pva.business_id = ?' : ''}
    ORDER BY pva.display_order ASC, pva.attribute_id ASC
  `;
  const pvaParams = bId ? [...productIds, bId] : [...productIds];
  const [pvaRows] = await runner.execute(pvaSql, pvaParams);

  // 2. Load master variations + representative location override
  const ovJoin = locationId
    ? {
        joinSql: 'LEFT JOIN product_variation_locations pvl_ov ON pvl_ov.variation_id = pv.id AND pvl_ov.location_id = ?',
        params: [Number(locationId)],
      }
    : buildDefaultOverrideJoinSql('product_variation_locations', 'variation_id', 'pv', 'pvl_ov', {
        allowedLocationIds,
      });

  const pvSql = `
    SELECT pv.id, pv.business_id, pv.product_id, pv.variation_key, pv.combination_label,
           pv.sku, pv.barcode, pv.image_url, pv.is_default, pv.created_at, pv.updated_at,
           pvl_ov.location_id AS eff_location_id,
           COALESCE(pvl_ov.price, 0.00) AS price,
           COALESCE(st_v.stock, 0) AS stock,
           COALESCE(pvl_ov.track_stock, 0) AS track_stock,
           CASE WHEN COALESCE(pvl_ov.track_stock, 0) = 1
             THEN IF(COALESCE(st_v.stock, 0) > 0, 'InStock', 'OutOfStock')
             ELSE COALESCE(pvl_ov.stock_status, 'InStock')
           END AS stock_status,
           COALESCE(pvl_ov.status, 'Active') AS status
    FROM product_variations pv
    ${ovJoin.joinSql}
    LEFT JOIN stocks st_v
      ON st_v.business_id = pv.business_id
     AND st_v.location_id = pvl_ov.location_id
     AND st_v.product_id = pv.product_id
     AND st_v.variation_scope_id = pv.id
    WHERE pv.product_id IN (${placeholders}) AND pv.is_deleted = 0
      ${bId ? 'AND pv.business_id = ?' : ''}
      ${activeOnly ? "AND COALESCE(pvl_ov.status, 'Active') = 'Active'" : ''}
    ORDER BY pv.is_default DESC, pv.id ASC
  `;
  const pvParams = [...ovJoin.params, ...productIds, ...(bId ? [bId] : [])];
  const [pvRows] = await runner.execute(pvSql, pvParams);

  const variationIds = pvRows.map((r) => Number(r.id));
  const optionsByVariationId = new Map();
  const usedOptionsByProductAttr = new Map(); // key: `${productId}:${attributeId}` -> Map<optId, opt>

  if (variationIds.length > 0) {
    const vPlaceholders = variationIds.map(() => '?').join(', ');
    const [pvoRows] = await runner.execute(
      `SELECT pvo.variation_id, pvo.attribute_id, pvo.option_id,
              va.name AS attribute_name,
              vo.name AS option_name, vo.color_hex, vo.display_order AS opt_display_order
       FROM product_variation_options pvo
       JOIN variation_attributes va ON pvo.attribute_id = va.id
       JOIN variation_options vo ON pvo.option_id = vo.id
       WHERE pvo.variation_id IN (${vPlaceholders})
       ORDER BY vo.display_order ASC, pvo.option_id ASC`,
      variationIds
    );

    const pvProductByVarId = new Map(pvRows.map((r) => [Number(r.id), Number(r.product_id)]));
    for (const row of pvoRows) {
      const vId = Number(row.variation_id);
      if (!optionsByVariationId.has(vId)) optionsByVariationId.set(vId, []);
      optionsByVariationId.get(vId).push({
        attribute_id: Number(row.attribute_id),
        attribute_name: row.attribute_name,
        option_id: Number(row.option_id),
        option_name: row.option_name,
        color_hex: row.color_hex || null,
        display_order: Number(row.opt_display_order) || 0,
      });

      const pId = pvProductByVarId.get(vId);
      const paKey = `${pId}:${row.attribute_id}`;
      if (!usedOptionsByProductAttr.has(paKey)) usedOptionsByProductAttr.set(paKey, new Map());
      usedOptionsByProductAttr.get(paKey).set(Number(row.option_id), {
        id: Number(row.option_id),
        option_id: Number(row.option_id),
        attribute_id: Number(row.attribute_id),
        name: row.option_name,
        color_hex: row.color_hex || null,
        display_order: Number(row.opt_display_order) || 0,
      });
    }
  }

  // Optional per-location overrides for admin LocationEditSelectorModal
  const varOverridesMap = new Map();
  if (includeLocationOverrides && variationIds.length > 0) {
    const vPlaceholders = variationIds.map(() => '?').join(', ');
    const [ovRows] = await runner.execute(
      `SELECT pvl.variation_id, pvl.location_id, l.name AS location_name, l.location_code,
              pvl.price, COALESCE(st_ov.stock, 0) AS stock, pvl.track_stock,
              CASE WHEN COALESCE(pvl.track_stock, 0) = 1
                THEN IF(COALESCE(st_ov.stock, 0) > 0, 'InStock', 'OutOfStock')
                ELSE COALESCE(pvl.stock_status, 'InStock')
              END AS stock_status,
              pvl.status
       FROM product_variation_locations pvl
       JOIN locations l ON l.id = pvl.location_id
       LEFT JOIN stocks st_ov
         ON st_ov.business_id = pvl.business_id
        AND st_ov.location_id = pvl.location_id
        AND st_ov.product_id = pvl.product_id
        AND st_ov.variation_scope_id = pvl.variation_id
       WHERE pvl.variation_id IN (${vPlaceholders})
       ORDER BY l.is_default DESC, l.id ASC`,
      variationIds
    );
    for (const ov of ovRows) {
      const vId = Number(ov.variation_id);
      if (!varOverridesMap.has(vId)) varOverridesMap.set(vId, []);
      varOverridesMap.get(vId).push({
        location_id: Number(ov.location_id),
        location_name: ov.location_name,
        location_code: ov.location_code,
        price: parseFloat(ov.price) || 0,
        track_stock: Boolean(ov.track_stock),
        stock: Boolean(ov.track_stock) ? parseInt(ov.stock, 10) || 0 : 0,
        stock_status: ov.stock_status || 'InStock',
        status: ov.status || 'Active',
      });
    }
  }

  // Group attributes and formatted variations by product_id
  const attrsByProdId = new Map();
  for (const row of pvaRows) {
    const pId = Number(row.product_id);
    if (!attrsByProdId.has(pId)) attrsByProdId.set(pId, []);
    const optMap = usedOptionsByProductAttr.get(`${pId}:${row.attribute_id}`);
    const opts = optMap
      ? Array.from(optMap.values()).sort((a, b) =>
          a.display_order !== b.display_order ? a.display_order - b.display_order : a.id - b.id
        )
      : [];
    attrsByProdId.get(pId).push({
      attribute_id: Number(row.attribute_id),
      id: Number(row.attribute_id),
      name: row.attribute_name,
      display_order: Number(row.display_order) || 0,
      options: opts,
    });
  }

  const varsByProdId = new Map();
  for (const row of pvRows) {
    const pId = Number(row.product_id);
    const vId = Number(row.id);
    const track = Boolean(row.track_stock);
    const stockNum = track ? parseInt(row.stock, 10) || 0 : null;
    if (!varsByProdId.has(pId)) varsByProdId.set(pId, []);
    const vObj = {
      id: vId,
      product_id: pId,
      location_id: locationId ? Number(locationId) : row.eff_location_id ? Number(row.eff_location_id) : null,
      variation_key: row.variation_key,
      combination_label: row.combination_label,
      sku: row.sku || null,
      barcode: row.barcode || null,
      image_url: row.image_url || null,
      is_default: Boolean(row.is_default),
      price: parseFloat(row.price) || 0,
      track_stock: track,
      stock: stockNum,
      stock_status: row.stock_status || 'InStock',
      status: row.status || 'Active',
      options: optionsByVariationId.get(vId) || [],
      ...(includeLocationOverrides ? { location_overrides: varOverridesMap.get(vId) || [] } : {}),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
    varsByProdId.get(pId).push(vObj);
  }

  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const pId = Number(p.id);
    const vList = varsByProdId.get(pId) || [];
    const aList = attrsByProdId.get(pId) || [];
    p.variations = vList;
    p.variation_attributes = aList;
    p.variation_count = vList.length;
    p.has_variations = Boolean(p.has_variations) || vList.length > 0;
  }

  return list;
}

/**
 * Looks up an exact variation by scanned barcode OR SKU for `businessId` and branch context.
 */
async function findVariationByScanCode(
  runner,
  businessId,
  rawCode,
  { locationId = null, allowedLocationIds = null } = {}
) {
  const code = normalizeCode(rawCode);
  const bId = String(businessId || '').trim();
  if (!code || !bId) return null;

  const ovJoin = locationId
    ? {
        joinSql: 'LEFT JOIN product_variation_locations pvl_ov ON pvl_ov.variation_id = pv.id AND pvl_ov.location_id = ?',
        params: [Number(locationId)],
      }
    : buildDefaultOverrideJoinSql('product_variation_locations', 'variation_id', 'pv', 'pvl_ov', {
        allowedLocationIds,
      });

  const prodLocCheck = locationId
    ? 'AND EXISTS (SELECT 1 FROM product_locations pl_chk WHERE pl_chk.product_id = p.id AND pl_chk.location_id = ?)'
    : Array.isArray(allowedLocationIds) && allowedLocationIds.length > 0
      ? `AND EXISTS (SELECT 1 FROM product_locations pl_chk WHERE pl_chk.product_id = p.id AND pl_chk.location_id IN (${allowedLocationIds.map(() => '?').join(', ')}))`
      : '';

  const prodLocParams = locationId
    ? [Number(locationId)]
    : Array.isArray(allowedLocationIds) && allowedLocationIds.length > 0
      ? allowedLocationIds
      : [];

  const [rows] = await runner.execute(
    `SELECT pv.id, pv.product_id, pv.variation_key, pv.combination_label, pv.sku, pv.barcode,
            pv.image_url, pv.is_default,
            pvl_ov.location_id AS eff_location_id,
            COALESCE(pvl_ov.price, 0.00) AS price,
            COALESCE(st_v.stock, 0) AS stock,
            COALESCE(pvl_ov.track_stock, 0) AS track_stock,
            CASE WHEN COALESCE(pvl_ov.track_stock, 0) = 1
              THEN IF(COALESCE(st_v.stock, 0) > 0, 'InStock', 'OutOfStock')
              ELSE COALESCE(pvl_ov.stock_status, 'InStock')
            END AS stock_status,
            COALESCE(pvl_ov.status, 'Active') AS status
     FROM product_variations pv
     JOIN products p ON pv.product_id = p.id
     ${ovJoin.joinSql}
     LEFT JOIN stocks st_v
       ON st_v.business_id = pv.business_id
      AND st_v.location_id = pvl_ov.location_id
      AND st_v.product_id = pv.product_id
      AND st_v.variation_scope_id = pv.id
     WHERE pv.business_id = ? AND pv.is_deleted = 0
       AND (LOWER(pv.barcode) = LOWER(?) OR LOWER(pv.sku) = LOWER(?))
       ${prodLocCheck}
     ORDER BY (LOWER(pv.barcode) = LOWER(?)) DESC, (LOWER(pv.sku) = LOWER(?)) DESC, pv.id ASC
     LIMIT 1`,
    [...ovJoin.params, bId, code, code, ...prodLocParams, code, code]
  );

  if (rows.length === 0) return null;
  const r = rows[0];
  const [optRows] = await runner.execute(
    `SELECT pvo.attribute_id, pvo.option_id, va.name AS attribute_name, vo.name AS option_name, vo.color_hex
     FROM product_variation_options pvo
     JOIN variation_attributes va ON pvo.attribute_id = va.id
     JOIN variation_options vo ON pvo.option_id = vo.id
     WHERE pvo.variation_id = ?
     ORDER BY vo.display_order ASC, pvo.option_id ASC`,
    [r.id]
  );

  const track = Boolean(r.track_stock);
  return {
    id: Number(r.id),
    product_id: Number(r.product_id),
    location_id: locationId ? Number(locationId) : r.eff_location_id ? Number(r.eff_location_id) : null,
    variation_key: r.variation_key,
    combination_label: r.combination_label,
    sku: r.sku || null,
    barcode: r.barcode || null,
    image_url: r.image_url || null,
    is_default: Boolean(r.is_default),
    price: parseFloat(r.price) || 0,
    track_stock: track,
    stock: track ? parseInt(r.stock, 10) || 0 : null,
    stock_status: r.stock_status || 'InStock',
    status: r.status || 'Active',
    options: optRows.map((o) => ({
      attribute_id: Number(o.attribute_id),
      attribute_name: o.attribute_name,
      option_id: Number(o.option_id),
      option_name: o.option_name,
      color_hex: o.color_hex || null,
    })),
  };
}

/**
 * Deducts/restores variation stock in centralized `stocks` and syncs `stock_status` / `stock_movements`.
 */
async function applyVariationLocationStockDelta(
  conn,
  {
    productId,
    variationId,
    locationId = null,
    businessId,
    delta,
    orderId = null,
    terminalId = null,
    userId = null,
    changeType = 'Sale',
    notes = '',
    mode = 'deduct',
  }
) {
  if (!productId || !variationId || !delta) return null;

  let locNum =
    locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
      ? Number(locationId)
      : null;

  let pvlRow = null;
  if (locNum) {
    const [rows] = await conn.execute(
      `SELECT id, location_id, track_stock, stock_status
       FROM product_variation_locations
       WHERE variation_id = ? AND location_id = ?
       LIMIT 1 FOR UPDATE`,
      [variationId, locNum]
    );
    if (rows.length > 0) pvlRow = rows[0];
  } else {
    const defLoc = await getDefaultLocationForBusiness(businessId, conn);
    if (defLoc && defLoc.id) {
      const [rows] = await conn.execute(
        `SELECT id, location_id, track_stock, stock_status
         FROM product_variation_locations
         WHERE variation_id = ? AND location_id = ?
         LIMIT 1 FOR UPDATE`,
        [variationId, defLoc.id]
      );
      if (rows.length > 0) {
        pvlRow = rows[0];
        locNum = Number(pvlRow.location_id);
      }
    }
    if (!pvlRow) {
      const [rows] = await conn.execute(
        `SELECT id, location_id, track_stock, stock_status
         FROM product_variation_locations
         WHERE variation_id = ?
         ORDER BY location_id ASC LIMIT 1 FOR UPDATE`,
        [variationId]
      );
      if (rows.length > 0) {
        pvlRow = rows[0];
        locNum = Number(pvlRow.location_id);
      }
    }
  }

  if (!pvlRow || Number(pvlRow.track_stock) !== 1) return null;

  const [stockRows] = await conn.execute(
    `SELECT id, stock
       FROM stocks
      WHERE business_id = ? AND location_id = ? AND product_id = ? AND variation_scope_id = ?
      LIMIT 1 FOR UPDATE`,
    [businessId, locNum, productId, variationId]
  );
  const stockRow = stockRows[0] || null;
  const prevStock = stockRow ? parseInt(stockRow.stock, 10) || 0 : 0;
  const prevStatus = pvlRow.stock_status || 'InStock';
  const newStock = Math.max(0, prevStock - delta);
  const newStockStatus =
    mode === 'restore'
      ? newStock > 0
        ? prevStatus === 'OutOfStock'
          ? 'InStock'
          : prevStatus
        : prevStatus
      : newStock === 0
        ? 'OutOfStock'
        : prevStatus === 'OutOfStock'
          ? 'InStock'
          : prevStatus;

  if (stockRow) {
    await conn.execute('UPDATE stocks SET stock = ?, updated_at = NOW() WHERE id = ?', [newStock, stockRow.id]);
  } else {
    await conn.execute(
      'INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock) VALUES (?, ?, ?, ?, ?)',
      [businessId, locNum, productId, variationId, newStock]
    );
  }

  await conn.execute(
    'UPDATE product_variation_locations SET stock_status = ?, updated_at = NOW() WHERE id = ?',
    [newStockStatus, pvlRow.id]
  );

  await conn.execute(
    `INSERT INTO stock_movements
       (business_id, location_id, product_id, variation_id, terminal_id, user_id, order_id, change_type, quantity_changed, previous_stock, new_stock, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      businessId,
      locNum,
      productId,
      variationId,
      terminalId ?? null,
      userId ?? null,
      orderId ?? null,
      changeType,
      -delta,
      prevStock,
      newStock,
      notes,
    ]
  );

  return {
    product_id: Number(productId),
    variation_id: Number(variationId),
    ...(locNum ? { location_id: locNum } : {}),
    stock: newStock,
    track_stock: true,
    stock_status: newStockStatus,
  };
}

module.exports = {
  VARIATION_OVERRIDE_COLS,
  normalizeCode,
  parseBoolFlag,
  normalizeStockStatus,
  sanitizeCode39Token,
  buildVariationKeyAndLabel,
  assertUniqueProductAndVariationCodes,
  generateUniqueVariationCodes,
  saveProductVariationsTransactional,
  attachVariationsToProducts,
  findVariationByScanCode,
  applyVariationLocationStockDelta,
};
