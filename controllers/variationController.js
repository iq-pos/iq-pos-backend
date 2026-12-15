const db = require('../config/db');
const {
  normalizeCode,
  parseBoolFlag,
  normalizeStockStatus,
  buildVariationKeyAndLabel,
  generateUniqueVariationCodes,
  saveProductVariationsTransactional,
  attachVariationsToProducts,
} = require('../utils/variationHelper');
const {
  markProductUpdatedForAllTerminals,
  markEntitiesUpdatedForAllTerminals,
} = require('../utils/productSyncTracker');

function getBusinessId(req) {
  return String(
    req.businessId ||
      req.user?.business_id ||
      req.headers['x-business-id'] ||
      req.query?.business_id ||
      req.body?.business_id ||
      ''
  ).trim();
}

function getLocationContext(req) {
  return {
    locationId: req.locationScope === 'all' ? null : req.locationId || null,
    allowedLocationIds: req.locationScope === 'all' ? req.locationIds || [] : null,
  };
}

function getOriginTerminalId(req) {
  const raw = req.headers?.['x-terminal-id'] || req.body?.terminal_id || null;
  const num = raw !== null && raw !== undefined ? parseInt(raw, 10) : null;
  return Number.isFinite(num) && num > 0 ? num : null;
}

async function hydrateAttributeOptions(runner, businessId, attrIds = [], includeInactive = true) {
  if (!attrIds.length) return new Map();
  const placeholders = attrIds.map(() => '?').join(', ');
  const [rows] = await runner.execute(
    `SELECT id, business_id, attribute_id, name, color_hex, display_order, status, created_at, updated_at
     FROM variation_options
     WHERE business_id = ? AND is_deleted = 0 AND attribute_id IN (${placeholders})
       ${includeInactive ? '' : "AND status = 'Active'"}
     ORDER BY display_order ASC, id ASC`,
    [businessId, ...attrIds]
  );
  const map = new Map();
  for (const r of rows) {
    const aId = Number(r.attribute_id);
    if (!map.has(aId)) map.set(aId, []);
    map.get(aId).push({
      id: Number(r.id),
      attribute_id: aId,
      name: r.name,
      color_hex: r.color_hex || null,
      display_order: Number(r.display_order) || 0,
      status: r.status || 'Active',
    });
  }
  return map;
}

async function refreshAffectedProductLabelsAndSync(businessId, productIds = [], excludeTerminalId = null) {
  const uniqueIds = Array.from(
    new Set(productIds.map((id) => parseInt(id, 10)).filter((id) => Number.isFinite(id) && id > 0))
  );
  if (uniqueIds.length === 0) return;

  for (const pId of uniqueIds) {
    const [pvaRows] = await db.execute(
      'SELECT attribute_id, display_order FROM product_variation_attributes WHERE product_id = ? AND business_id = ?',
      [pId, businessId]
    );
    const attrOrderMap = new Map(pvaRows.map((r) => [Number(r.attribute_id), Number(r.display_order) || 0]));

    const [pvRows] = await db.execute(
      'SELECT id FROM product_variations WHERE product_id = ? AND business_id = ? AND is_deleted = 0',
      [pId, businessId]
    );
    for (const pv of pvRows) {
      const [optRows] = await db.execute(
        `SELECT pvo.attribute_id, pvo.option_id, va.name AS attribute_name, vo.name AS option_name, vo.color_hex
         FROM product_variation_options pvo
         JOIN variation_attributes va ON pvo.attribute_id = va.id
         JOIN variation_options vo ON pvo.option_id = vo.id
         WHERE pvo.variation_id = ?`,
        [pv.id]
      );
      const { variationKey, combinationLabel } = buildVariationKeyAndLabel(optRows, attrOrderMap);
      await db.execute(
        'UPDATE product_variations SET variation_key = ?, combination_label = ?, updated_at = NOW() WHERE id = ?',
        [variationKey, combinationLabel, pv.id]
      );
    }
  }

  await markEntitiesUpdatedForAllTerminals(
    uniqueIds.map((id) => ({ entityType: 'product', entityId: id, changeType: 'updated' })),
    businessId,
    { excludeTerminalId }
  );
}

/**
 * GET /api/variations/attributes
 */
async function getVariationAttributes(req, res) {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) return res.status(400).json({ success: false, message: 'Business ID is required.' });

    const includeInactive = String(req.query.include_inactive ?? 'true').toLowerCase() !== 'false';
    const search = String(req.query.search || '').trim();

    let sql = `
      SELECT va.id, va.business_id, va.name, va.display_order, va.status, va.created_at, va.updated_at,
             (SELECT COUNT(DISTINCT pva.product_id) FROM product_variation_attributes pva WHERE pva.attribute_id = va.id) AS linked_product_count
      FROM variation_attributes va
      WHERE va.business_id = ? AND va.is_deleted = 0
    `;
    const params = [businessId];
    if (!includeInactive) sql += " AND va.status = 'Active'";
    if (search) {
      sql += ` AND (LOWER(va.name) LIKE LOWER(?) OR EXISTS (
        SELECT 1 FROM variation_options vo
        WHERE vo.attribute_id = va.id AND vo.is_deleted = 0 AND LOWER(vo.name) LIKE LOWER(?)
      ))`;
      params.push(`%${search}%`, `%${search}%`);
    }
    sql += ' ORDER BY va.display_order ASC, va.id ASC';

    const [attrs] = await db.execute(sql, params);
    const optMap = await hydrateAttributeOptions(
      db,
      businessId,
      attrs.map((a) => Number(a.id)),
      includeInactive
    );

    const formatted = attrs.map((a) => ({
      id: Number(a.id),
      business_id: a.business_id,
      name: a.name,
      display_order: Number(a.display_order) || 0,
      status: a.status || 'Active',
      linked_product_count: Number(a.linked_product_count) || 0,
      options: optMap.get(Number(a.id)) || [],
      created_at: a.created_at,
      updated_at: a.updated_at,
    }));

    return res.status(200).json({ success: true, attributes: formatted });
  } catch (error) {
    console.error('getVariationAttributes error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load variation attributes.' });
  }
}

/**
 * POST /api/variations/attributes
 */
async function createVariationAttribute(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = getBusinessId(req);
    const name = String(req.body?.name || '').trim();
    if (!businessId) return res.status(400).json({ success: false, message: 'Business ID is required.' });
    if (!name) return res.status(400).json({ success: false, message: 'Attribute name is required.' });

    const displayOrder = Math.max(0, parseInt(req.body?.display_order, 10) || 0);
    const status = req.body?.status === 'Inactive' ? 'Inactive' : 'Active';
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options : [];

    await conn.beginTransaction();

    const [dup] = await conn.execute(
      'SELECT id, is_deleted FROM variation_attributes WHERE business_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
      [businessId, name]
    );
    let attrId;
    if (dup.length > 0 && Number(dup[0].is_deleted) === 0) {
      await conn.rollback();
      return res.status(409).json({ success: false, message: `Variation attribute "${name}" already exists.` });
    } else if (dup.length > 0) {
      attrId = Number(dup[0].id);
      await conn.execute(
        'UPDATE variation_attributes SET name = ?, display_order = ?, status = ?, is_deleted = 0, updated_at = NOW() WHERE id = ?',
        [name, displayOrder, status, attrId]
      );
    } else {
      const [ins] = await conn.execute(
        'INSERT INTO variation_attributes (business_id, name, display_order, status) VALUES (?, ?, ?, ?)',
        [businessId, name, displayOrder, status]
      );
      attrId = Number(ins.insertId);
    }

    const seenNames = new Set();
    for (let i = 0; i < rawOptions.length; i += 1) {
      const o = typeof rawOptions[i] === 'string' ? { name: rawOptions[i] } : rawOptions[i];
      const optName = String(o?.name || '').trim();
      if (!optName || seenNames.has(optName.toLowerCase())) continue;
      seenNames.add(optName.toLowerCase());
      const colorHex = normalizeCode(o?.color_hex);
      const optOrder = o?.display_order != null ? parseInt(o.display_order, 10) || 0 : i;
      const optStatus = o?.status === 'Inactive' ? 'Inactive' : 'Active';

      const [existingOpt] = await conn.execute(
        'SELECT id FROM variation_options WHERE business_id = ? AND attribute_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
        [businessId, attrId, optName]
      );
      if (existingOpt.length > 0) {
        await conn.execute(
          `UPDATE variation_options
           SET name = ?, color_hex = ?, display_order = ?, status = ?, is_deleted = 0, updated_at = NOW()
           WHERE id = ?`,
          [optName, colorHex, optOrder, optStatus, existingOpt[0].id]
        );
      } else {
        await conn.execute(
          `INSERT INTO variation_options (business_id, attribute_id, name, color_hex, display_order, status)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [businessId, attrId, optName, colorHex, optOrder, optStatus]
        );
      }
    }

    await conn.commit();

    const optMap = await hydrateAttributeOptions(db, businessId, [attrId], true);
    const [[attrRow]] = await db.execute('SELECT * FROM variation_attributes WHERE id = ?', [attrId]);
    return res.status(201).json({
      success: true,
      attribute: {
        id: Number(attrRow.id),
        business_id: attrRow.business_id,
        name: attrRow.name,
        display_order: Number(attrRow.display_order) || 0,
        status: attrRow.status,
        options: optMap.get(attrId) || [],
      },
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    console.error('createVariationAttribute error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create variation attribute.' });
  } finally {
    conn.release();
  }
}

/**
 * PUT /api/variations/attributes/:id
 */
async function updateVariationAttribute(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = getBusinessId(req);
    const attrId = parseInt(req.params.id, 10);
    if (!businessId || !attrId) {
      return res.status(400).json({ success: false, message: 'Valid business_id and attribute ID are required.' });
    }

    const [existingRows] = await conn.execute(
      'SELECT * FROM variation_attributes WHERE id = ? AND business_id = ? AND is_deleted = 0 LIMIT 1',
      [attrId, businessId]
    );
    if (existingRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Variation attribute not found.' });
    }
    const existing = existingRows[0];

    const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : existing.name;
    if (!name) return res.status(400).json({ success: false, message: 'Attribute name is required.' });

    const [dup] = await conn.execute(
      'SELECT id FROM variation_attributes WHERE business_id = ? AND LOWER(name) = LOWER(?) AND id <> ? AND is_deleted = 0 LIMIT 1',
      [businessId, name, attrId]
    );
    if (dup.length > 0) {
      return res.status(409).json({ success: false, message: `Variation attribute "${name}" already exists.` });
    }

    const displayOrder =
      req.body?.display_order !== undefined ? Math.max(0, parseInt(req.body.display_order, 10) || 0) : existing.display_order;
    const status = req.body?.status !== undefined ? (req.body.status === 'Inactive' ? 'Inactive' : 'Active') : existing.status;

    await conn.beginTransaction();
    await conn.execute(
      'UPDATE variation_attributes SET name = ?, display_order = ?, status = ?, updated_at = NOW() WHERE id = ?',
      [name, displayOrder, status, attrId]
    );

    // Optional inline options sync when options[] array is supplied
    if (Array.isArray(req.body?.options)) {
      const seenNames = new Set();
      for (let i = 0; i < req.body.options.length; i += 1) {
        const raw = typeof req.body.options[i] === 'string' ? { name: req.body.options[i] } : req.body.options[i];
        const optName = String(raw?.name || '').trim();
        if (!optName || seenNames.has(optName.toLowerCase())) continue;
        seenNames.add(optName.toLowerCase());
        const colorHex = normalizeCode(raw?.color_hex);
        const optOrder = raw?.display_order != null ? parseInt(raw.display_order, 10) || 0 : i;
        const optStatus = raw?.status === 'Inactive' ? 'Inactive' : 'Active';
        const optId = raw?.id ? parseInt(raw.id, 10) : null;

        if (optId) {
          await conn.execute(
            `UPDATE variation_options
             SET name = ?, color_hex = ?, display_order = ?, status = ?, is_deleted = 0, updated_at = NOW()
             WHERE id = ? AND attribute_id = ? AND business_id = ?`,
            [optName, colorHex, optOrder, optStatus, optId, attrId, businessId]
          );
        } else {
          const [exOpt] = await conn.execute(
            'SELECT id FROM variation_options WHERE business_id = ? AND attribute_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
            [businessId, attrId, optName]
          );
          if (exOpt.length > 0) {
            await conn.execute(
              `UPDATE variation_options
               SET name = ?, color_hex = ?, display_order = ?, status = ?, is_deleted = 0, updated_at = NOW()
               WHERE id = ?`,
              [optName, colorHex, optOrder, optStatus, exOpt[0].id]
            );
          } else {
            await conn.execute(
              `INSERT INTO variation_options (business_id, attribute_id, name, color_hex, display_order, status)
               VALUES (?, ?, ?, ?, ?, ?)`,
              [businessId, attrId, optName, colorHex, optOrder, optStatus]
            );
          }
        }
      }
    }

    await conn.commit();

    // Cascade label refresh + terminal sync for linked products
    const [linkedProds] = await db.execute(
      'SELECT DISTINCT product_id FROM product_variation_attributes WHERE attribute_id = ? AND business_id = ?',
      [attrId, businessId]
    );
    await refreshAffectedProductLabelsAndSync(
      businessId,
      linkedProds.map((r) => r.product_id),
      getOriginTerminalId(req)
    );

    const optMap = await hydrateAttributeOptions(db, businessId, [attrId], true);
    const [[attrRow]] = await db.execute('SELECT * FROM variation_attributes WHERE id = ?', [attrId]);
    return res.status(200).json({
      success: true,
      attribute: {
        id: Number(attrRow.id),
        business_id: attrRow.business_id,
        name: attrRow.name,
        display_order: Number(attrRow.display_order) || 0,
        status: attrRow.status,
        options: optMap.get(attrId) || [],
      },
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    console.error('updateVariationAttribute error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update variation attribute.' });
  } finally {
    conn.release();
  }
}

/**
 * DELETE /api/variations/attributes/:id
 */
async function deleteVariationAttribute(req, res) {
  try {
    const businessId = getBusinessId(req);
    const attrId = parseInt(req.params.id, 10);
    if (!businessId || !attrId) {
      return res.status(400).json({ success: false, message: 'Valid attribute ID is required.' });
    }

    const [[linked]] = await db.execute(
      `SELECT COUNT(DISTINCT pva.product_id) AS cnt
       FROM product_variation_attributes pva
       JOIN product_variations pv ON pv.product_id = pva.product_id AND pv.is_deleted = 0
       WHERE pva.attribute_id = ? AND pva.business_id = ?`,
      [attrId, businessId]
    );
    if (Number(linked?.cnt || 0) > 0 && String(req.query.force || '').toLowerCase() !== 'true') {
      return res.status(409).json({
        success: false,
        message: 'This variation attribute is currently linked to products. Remove it from products first or set status to Inactive.',
      });
    }

    await db.execute(
      "UPDATE variation_attributes SET is_deleted = 1, status = 'Inactive', updated_at = NOW() WHERE id = ? AND business_id = ?",
      [attrId, businessId]
    );
    await db.execute(
      "UPDATE variation_options SET is_deleted = 1, status = 'Inactive', updated_at = NOW() WHERE attribute_id = ? AND business_id = ?",
      [attrId, businessId]
    );
    return res.status(200).json({ success: true, message: 'Variation attribute deleted.' });
  } catch (error) {
    console.error('deleteVariationAttribute error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete variation attribute.' });
  }
}

/**
 * POST /api/variations/attributes/:id/options
 */
async function createVariationOption(req, res) {
  try {
    const businessId = getBusinessId(req);
    const attrId = parseInt(req.params.id, 10);
    if (!businessId || !attrId) {
      return res.status(400).json({ success: false, message: 'Valid attribute ID is required.' });
    }

    const [attrs] = await db.execute(
      'SELECT id FROM variation_attributes WHERE id = ? AND business_id = ? AND is_deleted = 0 LIMIT 1',
      [attrId, businessId]
    );
    if (attrs.length === 0) {
      return res.status(404).json({ success: false, message: 'Variation attribute not found.' });
    }

    const listInput = Array.isArray(req.body?.options)
      ? req.body.options
      : [{ name: req.body?.name, color_hex: req.body?.color_hex, display_order: req.body?.display_order }];

    const created = [];
    for (let i = 0; i < listInput.length; i += 1) {
      const item = typeof listInput[i] === 'string' ? { name: listInput[i] } : listInput[i];
      const optName = String(item?.name || '').trim();
      if (!optName) {
        if (!Array.isArray(req.body?.options)) {
          return res.status(400).json({ success: false, message: 'Option name is required.' });
        }
        continue;
      }
      const colorHex = normalizeCode(item?.color_hex);
      const displayOrder = item?.display_order != null ? parseInt(item.display_order, 10) || 0 : i;

      const [dup] = await db.execute(
        'SELECT id, is_deleted FROM variation_options WHERE business_id = ? AND attribute_id = ? AND LOWER(name) = LOWER(?) LIMIT 1',
        [businessId, attrId, optName]
      );
      if (dup.length > 0 && Number(dup[0].is_deleted) === 0) {
        if (!Array.isArray(req.body?.options)) {
          return res.status(409).json({ success: false, message: `Option "${optName}" already exists under this attribute.` });
        }
        continue;
      }

      let optId;
      if (dup.length > 0) {
        optId = Number(dup[0].id);
        await db.execute(
          "UPDATE variation_options SET name = ?, color_hex = ?, display_order = ?, status = 'Active', is_deleted = 0, updated_at = NOW() WHERE id = ?",
          [optName, colorHex, displayOrder, optId]
        );
      } else {
        const [ins] = await db.execute(
          'INSERT INTO variation_options (business_id, attribute_id, name, color_hex, display_order) VALUES (?, ?, ?, ?, ?)',
          [businessId, attrId, optName, colorHex, displayOrder]
        );
        optId = Number(ins.insertId);
      }
      created.push({
        id: optId,
        attribute_id: attrId,
        name: optName,
        color_hex: colorHex,
        display_order: displayOrder,
        status: 'Active',
      });
    }

    return res.status(201).json({
      success: true,
      option: created[0] || null,
      options: created,
    });
  } catch (error) {
    console.error('createVariationOption error:', error);
    return res.status(500).json({ success: false, message: 'Failed to create variation option.' });
  }
}

/**
 * PUT /api/variations/options/:optionId
 */
async function updateVariationOption(req, res) {
  try {
    const businessId = getBusinessId(req);
    const optionId = parseInt(req.params.optionId, 10);
    if (!businessId || !optionId) {
      return res.status(400).json({ success: false, message: 'Valid option ID is required.' });
    }

    const [rows] = await db.execute(
      'SELECT * FROM variation_options WHERE id = ? AND business_id = ? AND is_deleted = 0 LIMIT 1',
      [optionId, businessId]
    );
    if (rows.length === 0) return res.status(404).json({ success: false, message: 'Variation option not found.' });
    const existing = rows[0];

    const name = req.body?.name !== undefined ? String(req.body.name || '').trim() : existing.name;
    if (!name) return res.status(400).json({ success: false, message: 'Option name is required.' });

    const [dup] = await db.execute(
      'SELECT id FROM variation_options WHERE business_id = ? AND attribute_id = ? AND LOWER(name) = LOWER(?) AND id <> ? AND is_deleted = 0 LIMIT 1',
      [businessId, existing.attribute_id, name, optionId]
    );
    if (dup.length > 0) {
      return res.status(409).json({ success: false, message: `Option "${name}" already exists.` });
    }

    const colorHex = req.body?.color_hex !== undefined ? normalizeCode(req.body.color_hex) : existing.color_hex;
    const displayOrder = req.body?.display_order !== undefined ? Math.max(0, parseInt(req.body.display_order, 10) || 0) : existing.display_order;
    const status = req.body?.status !== undefined ? (req.body.status === 'Inactive' ? 'Inactive' : 'Active') : existing.status;

    await db.execute(
      'UPDATE variation_options SET name = ?, color_hex = ?, display_order = ?, status = ?, updated_at = NOW() WHERE id = ?',
      [name, colorHex, displayOrder, status, optionId]
    );

    const [linkedProds] = await db.execute(
      `SELECT DISTINCT pv.product_id
       FROM product_variation_options pvo
       JOIN product_variations pv ON pvo.variation_id = pv.id
       WHERE pvo.option_id = ? AND pv.business_id = ? AND pv.is_deleted = 0`,
      [optionId, businessId]
    );
    await refreshAffectedProductLabelsAndSync(
      businessId,
      linkedProds.map((r) => r.product_id),
      getOriginTerminalId(req)
    );

    return res.status(200).json({
      success: true,
      option: {
        id: optionId,
        attribute_id: Number(existing.attribute_id),
        name,
        color_hex: colorHex,
        display_order: displayOrder,
        status,
      },
    });
  } catch (error) {
    console.error('updateVariationOption error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update variation option.' });
  }
}

/**
 * DELETE /api/variations/options/:optionId
 */
async function deleteVariationOption(req, res) {
  try {
    const businessId = getBusinessId(req);
    const optionId = parseInt(req.params.optionId, 10);
    if (!businessId || !optionId) {
      return res.status(400).json({ success: false, message: 'Valid option ID is required.' });
    }

    const [[linked]] = await db.execute(
      `SELECT COUNT(*) AS cnt
       FROM product_variation_options pvo
       JOIN product_variations pv ON pvo.variation_id = pv.id AND pv.is_deleted = 0
       WHERE pvo.option_id = ? AND pv.business_id = ?`,
      [optionId, businessId]
    );
    if (Number(linked?.cnt || 0) > 0 && String(req.query.force || '').toLowerCase() !== 'true') {
      return res.status(409).json({
        success: false,
        message: 'Option is currently used in active product variations. Remove it from products first or set status to Inactive.',
      });
    }

    await db.execute(
      "UPDATE variation_options SET is_deleted = 1, status = 'Inactive', updated_at = NOW() WHERE id = ? AND business_id = ?",
      [optionId, businessId]
    );
    return res.status(200).json({ success: true, message: 'Variation option deleted.' });
  } catch (error) {
    console.error('deleteVariationOption error:', error);
    return res.status(500).json({ success: false, message: 'Failed to delete variation option.' });
  }
}

/**
 * GET /api/variations/products/:productId
 */
async function getProductVariations(req, res) {
  try {
    const businessId = getBusinessId(req);
    const productId = parseInt(req.params.productId, 10);
    if (!businessId || !productId) {
      return res.status(400).json({ success: false, message: 'Valid product ID is required.' });
    }

    const { locationId, allowedLocationIds } = getLocationContext(req);
    const includeLocationOverrides = String(req.query.include_overrides ?? 'true').toLowerCase() === 'true';

    const [rows] = await db.execute(
      'SELECT id, business_id, name, sku, barcode, product_type, has_variations FROM products WHERE id = ? AND business_id = ? LIMIT 1',
      [productId, businessId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }

    const product = rows[0];
    await attachVariationsToProducts(db, businessId, [product], {
      locationId,
      allowedLocationIds,
      includeLocationOverrides,
    });

    return res.status(200).json({
      success: true,
      product_id: Number(product.id),
      has_variations: Boolean(product.has_variations),
      variation_attributes: product.variation_attributes || [],
      variations: product.variations || [],
    });
  } catch (error) {
    console.error('getProductVariations error:', error);
    return res.status(500).json({ success: false, message: 'Failed to load product variations.' });
  }
}

/**
 * PUT /api/variations/products/:productId
 */
async function saveProductVariations(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = getBusinessId(req);
    const productId = parseInt(req.params.productId, 10);
    if (!businessId || !productId) {
      return res.status(400).json({ success: false, message: 'Valid product ID is required.' });
    }

    const [pRows] = await conn.execute(
      'SELECT id, name, product_type FROM products WHERE id = ? AND business_id = ? LIMIT 1',
      [productId, businessId]
    );
    if (pRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Product not found.' });
    }
    if (pRows[0].product_type === 'combo') {
      return res.status(400).json({ success: false, message: 'Combo products cannot have product variations.' });
    }

    const { locationId, allowedLocationIds } = getLocationContext(req);
    const explicitLocId =
      req.body?.location_id != null && Number.isFinite(Number(req.body.location_id))
        ? Number(req.body.location_id)
        : locationId;

    await conn.beginTransaction();
    const { affectedLocationIds } = await saveProductVariationsTransactional(conn, {
      businessId,
      productId,
      locationId: explicitLocId,
      targetLocationIds: Array.isArray(req.body?.location_ids) ? req.body.location_ids : [],
      attributes: Array.isArray(req.body?.attributes) ? req.body.attributes : [],
      variations: Array.isArray(req.body?.variations) ? req.body.variations : [],
      replaceAll: req.body?.replace_all !== false,
      actorUserId: req.user?.id || req.body?.user_id || null,
      terminalId: getOriginTerminalId(req),
      preserveOtherLocations: req.body?.apply_to_all_locations !== true,
    });
    await conn.commit();

    try {
      await markProductUpdatedForAllTerminals(productId, businessId, 'updated', {
        excludeTerminalId: getOriginTerminalId(req),
        locationIds: affectedLocationIds,
      });
    } catch (_) {}

    const product = { id: productId, business_id: businessId, has_variations: true };
    await attachVariationsToProducts(db, businessId, [product], {
      locationId: explicitLocId || locationId,
      allowedLocationIds,
      includeLocationOverrides: true,
    });

    return res.status(200).json({
      success: true,
      message: 'Product variations saved.',
      product_id: productId,
      has_variations: Boolean(product.has_variations),
      variation_attributes: product.variation_attributes || [],
      variations: product.variations || [],
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    if (error && error.status && error.status >= 400 && error.status < 500) {
      return res.status(error.status).json({ success: false, message: error.message });
    }
    if (error && error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({
        success: false,
        message: 'Duplicate SKU, Barcode, or variation combination detected.',
      });
    }
    console.error('saveProductVariations error:', error);
    return res.status(500).json({ success: false, message: 'Failed to save product variations.' });
  } finally {
    conn.release();
  }
}

/**
 * POST /api/variations/generate-codes
 */
async function generateVariationCodes(req, res) {
  try {
    const businessId = getBusinessId(req);
    if (!businessId) return res.status(400).json({ success: false, message: 'Business ID is required.' });
    const productId = req.body?.product_id ? parseInt(req.body.product_id, 10) : null;
    const combinations = Array.isArray(req.body?.combinations) ? req.body.combinations : [];
    const generated = await generateUniqueVariationCodes(db, businessId, productId, combinations);
    return res.status(200).json({ success: true, codes: generated });
  } catch (error) {
    console.error('generateVariationCodes error:', error);
    return res.status(500).json({ success: false, message: 'Failed to generate variation codes.' });
  }
}

/**
 * PATCH /api/variations/:variationId/adjust-stock
 */
async function adjustVariationStock(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = getBusinessId(req);
    const variationId = parseInt(req.params.variationId, 10);
    if (!businessId || !variationId) {
      return res.status(400).json({ success: false, message: 'Valid variation ID is required.' });
    }

    const { locationId } = getLocationContext(req);
    const targetLocId =
      req.body?.location_id != null && Number.isFinite(Number(req.body.location_id))
        ? Number(req.body.location_id)
        : locationId;
    if (!targetLocId) {
      return res.status(400).json({ success: false, message: 'Select a specific location to adjust variation stock.' });
    }

    const change = req.body?.adjustment !== undefined ? parseInt(req.body.adjustment, 10) : null;
    const explicitStock = req.body?.stock !== undefined ? parseInt(req.body.stock, 10) : null;
    if ((change === null || Number.isNaN(change)) && (explicitStock === null || Number.isNaN(explicitStock))) {
      return res.status(400).json({ success: false, message: 'Provide stock or adjustment.' });
    }

    await conn.beginTransaction();
    const [varRows] = await conn.execute(
      `SELECT pv.id, pv.product_id, pv.combination_label, pvl.id AS pvl_id, pvl.stock, pvl.track_stock, pvl.stock_status
       FROM product_variations pv
       LEFT JOIN product_variation_locations pvl ON pvl.variation_id = pv.id AND pvl.location_id = ?
       WHERE pv.id = ? AND pv.business_id = ? AND pv.is_deleted = 0
       LIMIT 1 FOR UPDATE`,
      [targetLocId, variationId, businessId]
    );
    if (varRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Variation not found.' });
    }

    const vr = varRows[0];
    const prevStock = parseInt(vr.stock, 10) || 0;
    const newStock = Math.max(0, explicitStock !== null && !Number.isNaN(explicitStock) ? explicitStock : prevStock + change);
    const newStatus = normalizeStockStatus(vr.stock_status, true, newStock);

    if (vr.pvl_id) {
      await conn.execute(
        'UPDATE product_variation_locations SET track_stock = 1, stock = ?, stock_status = ?, updated_at = NOW() WHERE id = ?',
        [newStock, newStatus, vr.pvl_id]
      );
    } else {
      await conn.execute(
        `INSERT INTO product_variation_locations
           (business_id, product_id, variation_id, location_id, price, stock, track_stock, stock_status, status)
         VALUES (?, ?, ?, ?, 0.00, ?, 1, ?, 'Active')`,
        [businessId, vr.product_id, variationId, targetLocId, newStock, newStatus]
      );
    }

    await conn.execute(
      `INSERT INTO stock_movements
         (business_id, location_id, product_id, variation_id, terminal_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
       VALUES (?, ?, ?, ?, ?, ?, 'Adjustment', ?, ?, ?, ?)`,
      [
        businessId,
        targetLocId,
        vr.product_id,
        variationId,
        getOriginTerminalId(req),
        req.user?.id || null,
        newStock - prevStock,
        prevStock,
        newStock,
        String(req.body?.notes || `Manual adjustment (${vr.combination_label})`).slice(0, 255),
      ]
    );

    await conn.commit();
    try {
      await markProductUpdatedForAllTerminals(vr.product_id, businessId, 'updated', {
        excludeTerminalId: getOriginTerminalId(req),
        locationIds: [targetLocId],
      });
    } catch (_) {}

    return res.status(200).json({
      success: true,
      variation_id: variationId,
      product_id: Number(vr.product_id),
      location_id: targetLocId,
      track_stock: true,
      stock: newStock,
      stock_status: newStatus,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    console.error('adjustVariationStock error:', error);
    return res.status(500).json({ success: false, message: 'Failed to adjust variation stock.' });
  } finally {
    conn.release();
  }
}

/**
 * PATCH /api/variations/:variationId/stock-status
 */
async function updateVariationStockStatus(req, res) {
  try {
    const businessId = getBusinessId(req);
    const variationId = parseInt(req.params.variationId, 10);
    const { locationId } = getLocationContext(req);
    const targetLocId =
      req.body?.location_id != null && Number.isFinite(Number(req.body.location_id))
        ? Number(req.body.location_id)
        : locationId;
    if (!businessId || !variationId || !targetLocId) {
      return res.status(400).json({ success: false, message: 'Valid variation ID and location ID are required.' });
    }

    const stockStatus = req.body?.stock_status === 'OutOfStock' ? 'OutOfStock' : 'InStock';
    const [varRows] = await db.execute(
      'SELECT product_id FROM product_variations WHERE id = ? AND business_id = ? AND is_deleted = 0 LIMIT 1',
      [variationId, businessId]
    );
    if (varRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Variation not found.' });
    }
    const productId = Number(varRows[0].product_id);

    await db.execute(
      'UPDATE product_variation_locations SET stock_status = ?, updated_at = NOW() WHERE variation_id = ? AND location_id = ?',
      [stockStatus, variationId, targetLocId]
    );

    try {
      await markProductUpdatedForAllTerminals(productId, businessId, 'updated', {
        excludeTerminalId: getOriginTerminalId(req),
        locationIds: [targetLocId],
      });
    } catch (_) {}

    return res.status(200).json({
      success: true,
      variation_id: variationId,
      product_id: productId,
      location_id: targetLocId,
      stock_status: stockStatus,
    });
  } catch (error) {
    console.error('updateVariationStockStatus error:', error);
    return res.status(500).json({ success: false, message: 'Failed to update variation stock status.' });
  }
}

module.exports = {
  getVariationAttributes,
  createVariationAttribute,
  updateVariationAttribute,
  deleteVariationAttribute,
  createVariationOption,
  updateVariationOption,
  deleteVariationOption,
  getProductVariations,
  saveProductVariations,
  generateVariationCodes,
  adjustVariationStock,
  updateVariationStockStatus,
};
