const db = require('../config/db');
const { getDefaultLocationForBusiness } = require('../utils/locationValidator');

/**
 * Thrown when one or more Track-Stock-enabled items lack sufficient stock
 * or have no entry in the centralized `stocks` table during order placement.
 */
class InsufficientStockError extends Error {
  constructor(insufficientItems = [], message = 'Some items are out of stock or have insufficient quantity.') {
    super(message);
    this.name = 'InsufficientStockError';
    this.statusCode = 409;
    this.code = 'OUT_OF_STOCK';
    this.insufficientItems = Array.isArray(insufficientItems) ? insufficientItems : [];
  }

  toPayload() {
    return {
      success: false,
      code: this.code,
      message: this.message,
      insufficient_items: this.insufficientItems,
    };
  }
}

function normalizeVariationId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function toVariationScopeId(variationId) {
  const vId = normalizeVariationId(variationId);
  return vId ? vId : 0;
}

function stockTargetKey(productId, variationId) {
  return `${Number(productId)}:${toVariationScopeId(variationId)}`;
}

function parseStockTargetKey(key) {
  const [pStr, vStr] = String(key).split(':');
  const productId = parseInt(pStr, 10);
  const vScope = parseInt(vStr, 10) || 0;
  return {
    productId,
    variationId: vScope > 0 ? vScope : null,
    variationScopeId: vScope,
  };
}

function compareTargetKeys(aKey, bKey) {
  const a = parseStockTargetKey(aKey);
  const b = parseStockTargetKey(bKey);
  if (a.productId !== b.productId) return a.productId - b.productId;
  return a.variationScopeId - b.variationScopeId;
}

function isTrackStockTruthy(raw) {
  return raw === true || raw === 1 || raw === '1' || String(raw || '').toLowerCase() === 'true';
}

function deriveStockStatus(trackStock, stockVal, hasRow = true) {
  if (!trackStock) return 'InStock';
  if (!hasRow) return 'OutOfStock';
  return Number(stockVal || 0) > 0 ? 'InStock' : 'OutOfStock';
}

/**
 * Aggregates requested quantities per `(product_id, variation_id)`.
 * Supports both validation payloads (`stock`) and order line payloads (`quantity`).
 */
function aggregateRequestedItems(rawItems = [], { stockFieldPrimary = true } = {}) {
  const qtyByKey = new Map();
  if (!Array.isArray(rawItems)) return qtyByKey;

  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const productId = parseInt(item.product_id ?? item.productId, 10);
    if (!Number.isFinite(productId) || productId <= 0) continue;

    const variationId = normalizeVariationId(item.variation_id ?? item.variationId);
    const rawQty = stockFieldPrimary
      ? (item.stock ?? item.quantity ?? item.qty)
      : (item.quantity ?? item.stock ?? item.qty);
    const qty = parseInt(rawQty, 10);
    if (!Number.isFinite(qty) || qty <= 0) continue;

    const key = stockTargetKey(productId, variationId);
    qtyByKey.set(key, (qtyByKey.get(key) || 0) + qty);
  }
  return qtyByKey;
}

/**
 * Resolves effective location ID when omitted by a caller (e.g., default branch fallback).
 */
async function resolveStockLocationId(runner, businessId, locationId = null) {
  const explicitLoc = parseInt(locationId, 10);
  if (Number.isFinite(explicitLoc) && explicitLoc > 0) return explicitLoc;
  const defLoc = await getDefaultLocationForBusiness(businessId, runner);
  return defLoc && defLoc.id ? Number(defLoc.id) : null;
}

/**
 * Looks up existing `track_stock` configuration from `product_locations` (non-variation)
 * and `product_variation_locations` (variations), along with display metadata.
 */
async function resolveTrackStockConfigs(runner, { businessId, locationId, targetKeys = [] }) {
  const cfgMap = new Map();
  if (!businessId || !locationId || targetKeys.length === 0) return cfgMap;

  const baseProdIds = new Set();
  const varIds = new Set();
  for (const key of targetKeys) {
    const { productId, variationScopeId } = parseStockTargetKey(key);
    if (!Number.isFinite(productId) || productId <= 0) continue;
    if (variationScopeId > 0) {
      varIds.add(variationScopeId);
    } else {
      baseProdIds.add(productId);
    }
  }

  if (baseProdIds.size > 0) {
    const ids = Array.from(baseProdIds);
    const ph = ids.map(() => '?').join(', ');
    const [rows] = await runner.execute(
      `SELECT p.id AS product_id, p.name AS product_name, p.sku, p.has_variations,
              pl.track_stock
       FROM products p
       LEFT JOIN product_locations pl
         ON pl.product_id = p.id AND pl.location_id = ? AND pl.business_id = ?
       WHERE p.business_id = ? AND p.id IN (${ph})`,
      [Number(locationId), String(businessId), String(businessId), ...ids]
    );
    for (const r of rows) {
      const pid = Number(r.product_id);
      const key = stockTargetKey(pid, null);
      cfgMap.set(key, {
        product_id: pid,
        variation_id: null,
        variation_scope_id: 0,
        track_stock: isTrackStockTruthy(r.track_stock),
        product_name: r.product_name || `Product #${pid}`,
        variation_label: null,
        sku: r.sku || null,
      });
    }
  }

  if (varIds.size > 0) {
    const ids = Array.from(varIds);
    const ph = ids.map(() => '?').join(', ');
    const [rows] = await runner.execute(
      `SELECT pv.id AS variation_id, pv.product_id, pv.combination_label, pv.sku,
              p.name AS product_name, pvl.track_stock
       FROM product_variations pv
       JOIN products p ON p.id = pv.product_id
       LEFT JOIN product_variation_locations pvl
         ON pvl.variation_id = pv.id AND pvl.location_id = ? AND pvl.business_id = ?
       WHERE pv.business_id = ? AND pv.is_deleted = 0 AND pv.id IN (${ph})`,
      [Number(locationId), String(businessId), String(businessId), ...ids]
    );
    for (const r of rows) {
      const pid = Number(r.product_id);
      const vid = Number(r.variation_id);
      const key = stockTargetKey(pid, vid);
      cfgMap.set(key, {
        product_id: pid,
        variation_id: vid,
        variation_scope_id: vid,
        track_stock: isTrackStockTruthy(r.track_stock),
        product_name: r.product_name || `Product #${pid}`,
        variation_label: r.combination_label || null,
        sku: r.sku || null,
      });
    }
  }

  return cfgMap;
}

/**
 * Validates requested quantities (`{ product_id, variation_id?, stock }`) against `stocks`.
 * Only items with existing `track_stock = 1` are checked; untracked items are excluded/ignored.
 * When `excludeOrderId` is provided (open Dine-In order edit), only incremental additions > 0
 * above the quantities already committed on that open order are validated.
 */
async function validateStockAvailability(
  runner = db,
  { businessId, locationId = null, items = [], excludeOrderId = null } = {}
) {
  const bId = String(businessId || '').trim();
  const locId = await resolveStockLocationId(runner, bId, locationId);
  if (!bId || !locId) {
    return { valid: false, statusCode: 400, message: 'Valid business_id and location_id are required.', insufficient_items: [] };
  }

  const requestedMap = aggregateRequestedItems(items, { stockFieldPrimary: true });
  if (requestedMap.size === 0) {
    return { valid: true, insufficient_items: [] };
  }

  const heldQtyMap = new Map();
  const exclId = parseInt(excludeOrderId, 10);
  if (Number.isFinite(exclId) && exclId > 0) {
    const [txRows] = await runner.execute(
      `SELECT oi.product_id, COALESCE(oi.variation_id, 0) AS variation_scope_id, SUM(oi.quantity) AS total_qty
       FROM transactions t
       JOIN order_items oi ON oi.order_id = t.id
       WHERE t.id = ? AND t.business_id = ? AND t.location_id = ?
         AND t.order_status IN ('Pending', 'KitchenIn')
         AND oi.product_id IS NOT NULL
       GROUP BY oi.product_id, COALESCE(oi.variation_id, 0)`,
      [exclId, bId, locId]
    );
    for (const r of txRows) {
      heldQtyMap.set(stockTargetKey(r.product_id, r.variation_scope_id), Number(r.total_qty) || 0);
    }
  }

  const netRequestedMap = new Map();
  for (const [key, reqQty] of requestedMap.entries()) {
    const netQty = reqQty - (heldQtyMap.get(key) || 0);
    if (netQty > 0) {
      netRequestedMap.set(key, netQty);
    }
  }
  if (netRequestedMap.size === 0) {
    return { valid: true, insufficient_items: [] };
  }

  const targetKeys = Array.from(netRequestedMap.keys()).sort(compareTargetKeys);
  const cfgMap = await resolveTrackStockConfigs(runner, { businessId: bId, locationId: locId, targetKeys });

  const trackedKeys = targetKeys.filter((key) => cfgMap.get(key)?.track_stock === true);
  if (trackedKeys.length === 0) {
    return { valid: true, insufficient_items: [] };
  }

  const prodIds = Array.from(new Set(trackedKeys.map((k) => parseStockTargetKey(k).productId)));
  const ph = prodIds.map(() => '?').join(', ');
  const [stockRows] = await runner.execute(
    `SELECT product_id, variation_scope_id, stock
     FROM stocks
     WHERE business_id = ? AND location_id = ? AND product_id IN (${ph})`,
    [bId, locId, ...prodIds]
  );

  const stockByKey = new Map();
  for (const sr of stockRows) {
    stockByKey.set(stockTargetKey(sr.product_id, sr.variation_scope_id), Number(sr.stock));
  }

  const insufficient = [];
  for (const key of trackedKeys) {
    const cfg = cfgMap.get(key);
    const reqQty = netRequestedMap.get(key) || 0;
    const hasRecord = stockByKey.has(key);
    const available = hasRecord ? Number(stockByKey.get(key)) : 0;

    if (!hasRecord || available < reqQty) {
      insufficient.push({
        product_id: cfg.product_id,
        variation_id: cfg.variation_id,
        product_name: cfg.product_name,
        variation_label: cfg.variation_label,
        sku: cfg.sku,
        requested_stock: reqQty,
        available_stock: available,
        reason: !hasRecord ? 'MISSING_STOCK_RECORD' : 'INSUFFICIENT_STOCK',
      });
    }
  }

  return {
    valid: insufficient.length === 0,
    insufficient_items: insufficient,
  };
}

/**
 * Locks and applies transactional stock deductions (delta > 0) or restorations (delta < 0)
 * on the centralized `stocks` table for Track-Stock-enabled items ONLY.
 * Throws `InsufficientStockError` (HTTP 409) when stock record is missing or insufficient
 * unless `throwOnInsufficient` is false (e.g., historical offline sync reconciliation).
 */
async function applyTransactionalStockDelta(
  conn,
  {
    businessId,
    locationId = null,
    items = [],
    previousQtyMap = null,
    orderId = null,
    orderNumber = null,
    terminalId = null,
    userId = null,
    changeTypeSale = 'Sale',
    changeTypeRestore = 'Restock',
    notesPrefix = null,
    throwOnInsufficient = true,
  } = {}
) {
  const bId = String(businessId || '').trim();
  const locId = await resolveStockLocationId(conn, bId, locationId);
  if (!bId || !locId) {
    return { updatedStocks: [], stockShortages: [] };
  }

  const nextQtyMap = items instanceof Map
    ? items
    : aggregateRequestedItems(items, { stockFieldPrimary: false });
  const prevMap = previousQtyMap instanceof Map ? previousQtyMap : new Map();

  const allKeys = new Set([...prevMap.keys(), ...nextQtyMap.keys()]);
  const deltaByKey = new Map();
  for (const key of allKeys) {
    const delta = (nextQtyMap.get(key) || 0) - (prevMap.get(key) || 0);
    if (delta !== 0) deltaByKey.set(key, delta);
  }
  if (deltaByKey.size === 0) {
    return { updatedStocks: [], stockShortages: [] };
  }

  const sortedKeys = Array.from(deltaByKey.keys()).sort(compareTargetKeys);
  const cfgMap = await resolveTrackStockConfigs(conn, {
    businessId: bId,
    locationId: locId,
    targetKeys: sortedKeys,
  });

  const trackedKeys = sortedKeys.filter((k) => cfgMap.get(k)?.track_stock === true);
  if (trackedKeys.length === 0) {
    return { updatedStocks: [], stockShortages: [] };
  }

  // Pass 1: Lock rows in deterministic order and verify ALL deductions before any writes
  const lockedRows = new Map();
  const insufficient = [];

  for (const key of trackedKeys) {
    const { productId, variationScopeId } = parseStockTargetKey(key);
    const delta = deltaByKey.get(key);
    const cfg = cfgMap.get(key);

    const [rows] = await conn.execute(
      `SELECT id, stock
       FROM stocks
       WHERE business_id = ? AND location_id = ? AND product_id = ? AND variation_scope_id = ?
       LIMIT 1 FOR UPDATE`,
      [bId, locId, productId, variationScopeId]
    );
    const row = rows[0] || null;
    lockedRows.set(key, row);

    if (delta > 0) {
      const hasRow = Boolean(row);
      const available = hasRow ? Number(row.stock) : 0;
      if (!hasRow || available < delta) {
        insufficient.push({
          product_id: productId,
          variation_id: cfg.variation_id,
          product_name: cfg.product_name,
          variation_label: cfg.variation_label,
          sku: cfg.sku,
          requested_stock: delta,
          available_stock: available,
          reason: !hasRow ? 'MISSING_STOCK_RECORD' : 'INSUFFICIENT_STOCK',
        });
      }
    }
  }

  if (throwOnInsufficient && insufficient.length > 0) {
    throw new InsufficientStockError(insufficient);
  }

  // Pass 2: Apply updates strictly to `stocks` + audit ledger `stock_movements`
  const updatedStocks = [];
  const stockShortages = [];

  for (const key of trackedKeys) {
    const { productId, variationId, variationScopeId } = parseStockTargetKey(key);
    const delta = deltaByKey.get(key);
    const cfg = cfgMap.get(key);
    const row = lockedRows.get(key);
    const prevStock = row ? Number(row.stock) : 0;

    let newStock;
    let qtyChanged;

    if (delta > 0) {
      if (throwOnInsufficient) {
        const [updRes] = await conn.execute(
          `UPDATE stocks
           SET stock = stock - ?, updated_at = NOW()
           WHERE id = ? AND stock >= ?`,
          [delta, row.id, delta]
        );
        if (!updRes || updRes.affectedRows !== 1) {
          throw new InsufficientStockError([
            {
              product_id: productId,
              variation_id: variationId,
              product_name: cfg.product_name,
              variation_label: cfg.variation_label,
              sku: cfg.sku,
              requested_stock: delta,
              available_stock: prevStock,
              reason: 'INSUFFICIENT_STOCK',
            },
          ]);
        }
        newStock = prevStock - delta;
        qtyChanged = -delta;
      } else {
        // Offline historical reconciliation mode: clamp cleanly at 0 and record shortage
        if (prevStock < delta) {
          stockShortages.push({
            product_id: productId,
            variation_id: variationId,
            requested: delta,
            available: prevStock,
            shortage: delta - prevStock,
          });
        }
        newStock = Math.max(0, prevStock - delta);
        qtyChanged = newStock - prevStock;
        if (row) {
          await conn.execute('UPDATE stocks SET stock = ?, updated_at = NOW() WHERE id = ?', [
            newStock,
            row.id,
          ]);
        } else {
          await conn.execute(
            `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
             VALUES (?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
            [bId, locId, productId, variationId, newStock]
          );
        }
      }
    } else {
      const addQty = Math.abs(delta);
      newStock = prevStock + addQty;
      qtyChanged = addQty;
      if (row) {
        await conn.execute('UPDATE stocks SET stock = stock + ?, updated_at = NOW() WHERE id = ?', [
          addQty,
          row.id,
        ]);
      } else {
        await conn.execute(
          `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
           VALUES (?, ?, ?, ?, ?)
           ON DUPLICATE KEY UPDATE stock = stock + VALUES(stock), updated_at = NOW()`,
          [bId, locId, productId, variationId, addQty]
        );
      }
    }

    const labelSuffix = cfg.variation_label ? ` (${cfg.variation_label})` : '';
    const defaultNote =
      delta > 0
        ? `${notesPrefix || 'Sold'} in Order #${orderNumber || orderId || ''}${labelSuffix}`.trim()
        : `Item removed in Order #${orderNumber || orderId || ''}${labelSuffix}`.trim();

    await conn.execute(
      `INSERT INTO stock_movements
         (business_id, location_id, product_id, variation_id, terminal_id, user_id, order_id, change_type, quantity_changed, previous_stock, new_stock, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bId,
        locId,
        productId,
        variationId,
        terminalId ?? null,
        userId ?? null,
        orderId ?? null,
        delta > 0 ? changeTypeSale : changeTypeRestore,
        qtyChanged,
        prevStock,
        newStock,
        defaultNote.slice(0, 255),
      ]
    );

    updatedStocks.push({
      product_id: productId,
      variation_id: variationId,
      location_id: locId,
      stock: newStock,
      track_stock: true,
      stock_status: deriveStockStatus(true, newStock, true),
    });
  }

  return { updatedStocks, stockShortages };
}

/**
 * Restores stock cleanly into `stocks` for cancellations, refunds, or deleted active orders.
 * Enforces `order_items.restored_quantity` capping when `enforceOrderItemCap` is true
 * so overlapping refunds + cancellations or retries can never duplicate stock restoration.
 */
async function restoreOrderStock(
  conn,
  {
    businessId,
    locationId = null,
    items = [],
    orderId = null,
    terminalId = null,
    userId = null,
    changeType = 'Cancellation',
    notes = '',
    enforceOrderItemCap = false,
  } = {}
) {
  const bId = String(businessId || '').trim();
  const locId = await resolveStockLocationId(conn, bId, locationId);
  if (!bId || !locId || !Array.isArray(items) || items.length === 0) {
    return [];
  }

  const qtyByKey = new Map();
  for (const item of items) {
    if (!item || !item.product_id) continue;
    const productId = parseInt(item.product_id, 10);
    if (!Number.isFinite(productId) || productId <= 0) continue;
    const variationId = normalizeVariationId(item.variation_id);
    let restoreQty = parseInt(item.quantity ?? item.refund_quantity ?? 0, 10) || 0;
    if (restoreQty <= 0) continue;

    if (enforceOrderItemCap && item.order_item_id) {
      const [oiRows] = await conn.execute(
        `SELECT id, quantity, COALESCE(refunded_quantity, 0) AS refunded_quantity,
                COALESCE(restored_quantity, 0) AS restored_quantity
         FROM order_items
         WHERE id = ?
         LIMIT 1 FOR UPDATE`,
        [item.order_item_id]
      );
      if (oiRows.length === 0) continue;
      const oi = oiRows[0];
      const maxRestorable = Math.max(
        0,
        (parseInt(oi.quantity, 10) || 0) -
          (parseInt(oi.refunded_quantity, 10) || 0) -
          (parseInt(oi.restored_quantity, 10) || 0)
      );
      restoreQty = Math.min(restoreQty, maxRestorable);
      if (restoreQty <= 0) continue;

      await conn.execute(
        'UPDATE order_items SET restored_quantity = COALESCE(restored_quantity, 0) + ? WHERE id = ?',
        [restoreQty, oi.id]
      );
    }

    const key = stockTargetKey(productId, variationId);
    qtyByKey.set(key, (qtyByKey.get(key) || 0) + restoreQty);
  }

  if (qtyByKey.size === 0) return [];

  const sortedKeys = Array.from(qtyByKey.keys()).sort(compareTargetKeys);
  const cfgMap = await resolveTrackStockConfigs(conn, {
    businessId: bId,
    locationId: locId,
    targetKeys: sortedKeys,
  });

  const trackedKeys = sortedKeys.filter((k) => cfgMap.get(k)?.track_stock === true);
  if (trackedKeys.length === 0) return [];

  const updatedStocks = [];
  for (const key of trackedKeys) {
    const { productId, variationId, variationScopeId } = parseStockTargetKey(key);
    const addQty = qtyByKey.get(key) || 0;
    if (addQty <= 0) continue;

    const [rows] = await conn.execute(
      `SELECT id, stock
       FROM stocks
       WHERE business_id = ? AND location_id = ? AND product_id = ? AND variation_scope_id = ?
       LIMIT 1 FOR UPDATE`,
      [bId, locId, productId, variationScopeId]
    );
    const existing = rows[0] || null;
    const prevStock = existing ? Number(existing.stock) : 0;
    const newStock = prevStock + addQty;

    if (existing) {
      await conn.execute('UPDATE stocks SET stock = stock + ?, updated_at = NOW() WHERE id = ?', [
        addQty,
        existing.id,
      ]);
    } else {
      await conn.execute(
        `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE stock = stock + VALUES(stock), updated_at = NOW()`,
        [bId, locId, productId, variationId, addQty]
      );
    }

    await conn.execute(
      `INSERT INTO stock_movements
         (business_id, location_id, product_id, variation_id, terminal_id, user_id, order_id, change_type, quantity_changed, previous_stock, new_stock, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bId,
        locId,
        productId,
        variationId,
        terminalId ?? null,
        userId ?? null,
        orderId ?? null,
        changeType,
        addQty,
        prevStock,
        newStock,
        String(notes || `${changeType} restock`).slice(0, 255),
      ]
    );

    updatedStocks.push({
      product_id: productId,
      variation_id: variationId,
      location_id: locId,
      stock: newStock,
      track_stock: true,
      stock_status: deriveStockStatus(true, newStock, true),
    });
  }

  return updatedStocks;
}

/**
 * Fetches stock rows exclusively from `stocks` (joined with product/variation metadata
 * and existing `track_stock` flags) for Stock Management screen and POS SQLite sync.
 */
async function getStocksForLocation(
  runner = db,
  { businessId, locationId, search = '', category = '' } = {}
) {
  const bId = String(businessId || '').trim();
  const locId = await resolveStockLocationId(runner, bId, locationId);
  if (!bId || !locId) return { locationId: locId, stocks: [] };

  const searchTerm = String(search || '').trim().toLowerCase();
  const catTerm = String(category || '').trim();

  // Base (non-variation) products assigned to this location
  const baseWhere = [
    'p.business_id = ?',
    'pl.location_id = ?',
    'p.has_variations = 0',
  ];
  const baseParams = [locId, bId, locId];
  if (catTerm && catTerm !== 'All') {
    baseWhere.push('c.name = ?');
    baseParams.push(catTerm);
  }
  if (searchTerm) {
    baseWhere.push('(LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.sku, \'\')) LIKE ?)');
    baseParams.push(`%${searchTerm}%`, `%${searchTerm}%`);
  }

  const [baseRows] = await runner.execute(
    `SELECT p.id AS product_id,
            NULL AS variation_id,
            p.name AS product_name,
            NULL AS variation_label,
            p.sku,
            p.barcode,
            p.category_id,
            c.name AS category_name,
            p.image_url,
            p.product_type,
            COALESCE(pl.price, 0.00) AS price,
            COALESCE(pl.track_stock, 0) AS track_stock,
            COALESCE(pl.stock_status, 'InStock') AS stock_status,
            COALESCE(pl.status, 'Active') AS status,
            s.id AS stock_record_id,
            s.stock AS stock_qty,
            s.updated_at AS stock_updated_at
     FROM products p
     INNER JOIN product_locations pl
       ON pl.product_id = p.id AND pl.location_id = ? AND pl.business_id = p.business_id
     LEFT JOIN categories c ON p.category_id = c.id
     LEFT JOIN stocks s
       ON s.business_id = p.business_id
      AND s.location_id = pl.location_id
      AND s.product_id = p.id
      AND s.variation_scope_id = 0
     WHERE ${baseWhere.join(' AND ')}
     ORDER BY p.name ASC`,
    baseParams
  );

  // Variation rows for variable products assigned to this location
  const varWhere = [
    'pv.business_id = ?',
    'pv.is_deleted = 0',
    'pl.location_id = ?',
  ];
  const varParams = [locId, locId, bId, locId];
  if (catTerm && catTerm !== 'All') {
    varWhere.push('c.name = ?');
    varParams.push(catTerm);
  }
  if (searchTerm) {
    varWhere.push(
      '(LOWER(p.name) LIKE ? OR LOWER(pv.combination_label) LIKE ? OR LOWER(COALESCE(pv.sku, \'\')) LIKE ?)'
    );
    varParams.push(`%${searchTerm}%`, `%${searchTerm}%`, `%${searchTerm}%`);
  }

  const [varRows] = await runner.execute(
    `SELECT pv.product_id,
            pv.id AS variation_id,
            p.name AS product_name,
            pv.combination_label AS variation_label,
            pv.sku,
            pv.barcode,
            p.category_id,
            c.name AS category_name,
            COALESCE(pv.image_url, p.image_url) AS image_url,
            p.product_type,
            COALESCE(pvl.price, COALESCE(pl.price, 0.00)) AS price,
            COALESCE(pvl.track_stock, 0) AS track_stock,
            COALESCE(pvl.stock_status, COALESCE(pl.stock_status, 'InStock')) AS stock_status,
            COALESCE(pvl.status, COALESCE(pl.status, 'Active')) AS status,
            s.id AS stock_record_id,
            s.stock AS stock_qty,
            s.updated_at AS stock_updated_at
     FROM product_variations pv
     JOIN products p ON p.id = pv.product_id
     INNER JOIN product_locations pl
       ON pl.product_id = p.id AND pl.location_id = ? AND pl.business_id = p.business_id
     LEFT JOIN product_variation_locations pvl
       ON pvl.variation_id = pv.id AND pvl.location_id = ? AND pvl.business_id = pv.business_id
     LEFT JOIN categories c ON p.category_id = c.id
     LEFT JOIN stocks s
       ON s.business_id = pv.business_id
      AND s.location_id = pl.location_id
      AND s.product_id = pv.product_id
      AND s.variation_scope_id = pv.id
     WHERE ${varWhere.join(' AND ')}
     ORDER BY p.name ASC, pv.is_default DESC, pv.id ASC`,
    varParams
  );

  const normalizeRow = (r) => {
    const trackStock = isTrackStockTruthy(r.track_stock);
    const hasStockRecord = r.stock_record_id !== null && r.stock_record_id !== undefined;
    const stock = hasStockRecord ? Number(r.stock_qty) : (trackStock ? 0 : null);
    const availabilityStatus =
      String(r.stock_status || '').trim() === 'OutOfStock' ? 'OutOfStock' : 'InStock';
    const derivedStatus = deriveStockStatus(trackStock, stock ?? 0, hasStockRecord);
    const effectiveStockStatus =
      availabilityStatus === 'OutOfStock' ? 'OutOfStock' : derivedStatus;
    return {
      business_id: bId,
      location_id: locId,
      product_id: Number(r.product_id),
      variation_id: r.variation_id != null ? Number(r.variation_id) : null,
      product_name: r.product_name,
      variation_label: r.variation_label || null,
      sku: r.sku || null,
      barcode: r.barcode || null,
      category_id: r.category_id != null ? Number(r.category_id) : null,
      category_name: r.category_name || null,
      image_url: r.image_url || null,
      product_type: r.product_type || 'normal',
      price: parseFloat(r.price) || 0,
      track_stock: trackStock,
      has_stock_record: hasStockRecord,
      stock,
      stock_status: effectiveStockStatus,
      availability_status: availabilityStatus,
      status: r.status || 'Active',
      updated_at: r.stock_updated_at || null,
    };
  };

  const merged = [...baseRows.map(normalizeRow), ...varRows.map(normalizeRow)].sort((a, b) => {
    const nameCmp = String(a.product_name || '').localeCompare(String(b.product_name || ''));
    if (nameCmp !== 0) return nameCmp;
    return (a.variation_id || 0) - (b.variation_id || 0);
  });

  return { locationId: locId, stocks: merged };
}

/**
 * Adds or updates stock quantity strictly inside the `stocks` table.
 * Does NOT write stock quantities into `products`, `product_locations`, or `product_variation_locations`.
 */
async function upsertStockRecord(
  conn,
  {
    businessId,
    locationId,
    productId,
    variationId = null,
    stock = undefined,
    adjustment = undefined,
    trackStock = undefined,
    stockStatus = undefined,
    terminalId = null,
    userId = null,
    notes = null,
  } = {}
) {
  const bId = String(businessId || '').trim();
  const locId = parseInt(locationId, 10);
  const pId = parseInt(productId, 10);
  const vId = normalizeVariationId(variationId);
  const vScope = toVariationScopeId(vId);

  if (!bId || !Number.isFinite(locId) || locId <= 0 || !Number.isFinite(pId) || pId <= 0) {
    throw Object.assign(new Error('Valid business_id, location_id, and product_id are required.'), { statusCode: 400 });
  }

  let normalizedRequestedStatus;
  if (stockStatus !== undefined && stockStatus !== null && String(stockStatus).trim() !== '') {
    const cleanStatus = String(stockStatus).trim();
    if (cleanStatus !== 'InStock' && cleanStatus !== 'OutOfStock') {
      throw Object.assign(new Error('stock_status must be InStock or OutOfStock.'), { statusCode: 400 });
    }
    normalizedRequestedStatus = cleanStatus;
  }

  // Verify product (and variation if provided) belongs to business and location
  const [prodRows] = await conn.execute(
    `SELECT p.id, p.name, p.has_variations, pl.id AS pl_id,
            COALESCE(pl.track_stock, 0) AS track_stock,
            COALESCE(pl.stock_status, 'InStock') AS stock_status
     FROM products p
     LEFT JOIN product_locations pl
       ON pl.product_id = p.id AND pl.location_id = ? AND pl.business_id = p.business_id
     WHERE p.id = ? AND p.business_id = ?
     LIMIT 1`,
    [locId, pId, bId]
  );
  if (prodRows.length === 0) {
    throw Object.assign(new Error('Product not found for this business.'), { statusCode: 404 });
  }
  const prod = prodRows[0];
  if (!prod.pl_id) {
    throw Object.assign(new Error('Product is not assigned to the selected location.'), { statusCode: 400 });
  }

  let effectiveTrackStock = isTrackStockTruthy(prod.track_stock);
  let effectiveAvailabilityStatus =
    String(prod.stock_status || '').trim() === 'OutOfStock' ? 'OutOfStock' : 'InStock';
  let variationLabel = null;
  let sku = null;

  if (vId) {
    const [varRows] = await conn.execute(
      `SELECT pv.id, pv.combination_label, pv.sku,
              pvl.id AS pvl_id, COALESCE(pvl.track_stock, 0) AS track_stock,
              COALESCE(pvl.stock_status, COALESCE(pl.stock_status, 'InStock')) AS stock_status
       FROM product_variations pv
       LEFT JOIN product_locations pl
         ON pl.product_id = pv.product_id AND pl.location_id = ? AND pl.business_id = pv.business_id
       LEFT JOIN product_variation_locations pvl
         ON pvl.variation_id = pv.id AND pvl.location_id = ? AND pvl.business_id = pv.business_id
       WHERE pv.id = ? AND pv.product_id = ? AND pv.business_id = ? AND pv.is_deleted = 0
       LIMIT 1`,
      [locId, locId, vId, pId, bId]
    );
    if (varRows.length === 0) {
      throw Object.assign(new Error('Variation not found for this product and business.'), { statusCode: 404 });
    }
    const vr = varRows[0];
    variationLabel = vr.combination_label || null;
    sku = vr.sku || null;
    effectiveTrackStock = isTrackStockTruthy(vr.track_stock);
    effectiveAvailabilityStatus =
      String(vr.stock_status || '').trim() === 'OutOfStock' ? 'OutOfStock' : 'InStock';

    const trackProvided = trackStock !== undefined && trackStock !== null;
    const statusProvided = normalizedRequestedStatus !== undefined;
    if (trackProvided) {
      effectiveTrackStock = isTrackStockTruthy(trackStock);
    }
    if (statusProvided) {
      effectiveAvailabilityStatus = normalizedRequestedStatus;
    }

    if (trackProvided || statusProvided) {
      if (vr.pvl_id) {
        const setParts = [];
        const setVals = [];
        if (trackProvided) {
          setParts.push('track_stock = ?');
          setVals.push(effectiveTrackStock ? 1 : 0);
        }
        if (statusProvided) {
          setParts.push('stock_status = ?');
          setVals.push(effectiveAvailabilityStatus);
        }
        setParts.push('updated_at = NOW()');
        setVals.push(vr.pvl_id);
        await conn.execute(
          `UPDATE product_variation_locations SET ${setParts.join(', ')} WHERE id = ?`,
          setVals
        );
      } else {
        await conn.execute(
          `INSERT INTO product_variation_locations
             (business_id, product_id, variation_id, location_id, price, track_stock, stock_status, status)
           VALUES (?, ?, ?, ?, 0.00, ?, ?, 'Active')`,
          [bId, pId, vId, locId, effectiveTrackStock ? 1 : 0, effectiveAvailabilityStatus]
        );
      }
    }
  } else {
    const [pBaseRows] = await conn.execute('SELECT sku FROM products WHERE id = ? LIMIT 1', [pId]);
    sku = pBaseRows[0]?.sku || null;
    const trackProvided = trackStock !== undefined && trackStock !== null;
    const statusProvided = normalizedRequestedStatus !== undefined;
    if (trackProvided) {
      effectiveTrackStock = isTrackStockTruthy(trackStock);
    }
    if (statusProvided) {
      effectiveAvailabilityStatus = normalizedRequestedStatus;
    }
    if (trackProvided || statusProvided) {
      const setParts = [];
      const setVals = [];
      if (trackProvided) {
        setParts.push('track_stock = ?');
        setVals.push(effectiveTrackStock ? 1 : 0);
      }
      if (statusProvided) {
        setParts.push('stock_status = ?');
        setVals.push(effectiveAvailabilityStatus);
      }
      setParts.push('updated_at = NOW()');
      setVals.push(prod.pl_id);
      await conn.execute(
        `UPDATE product_locations SET ${setParts.join(', ')} WHERE id = ?`,
        setVals
      );
    }
  }

  const [existingRows] = await conn.execute(
    `SELECT id, stock
     FROM stocks
     WHERE business_id = ? AND location_id = ? AND product_id = ? AND variation_scope_id = ?
     LIMIT 1 FOR UPDATE`,
    [bId, locId, pId, vScope]
  );
  const existing = existingRows[0] || null;
  const prevStock = existing ? Number(existing.stock) : 0;

  let nextStock = prevStock;
  let qtyProvided = false;

  if (adjustment !== undefined && adjustment !== null && String(adjustment).trim() !== '') {
    const delta = parseInt(adjustment, 10);
    if (!Number.isFinite(delta)) {
      throw Object.assign(new Error('adjustment must be an integer.'), { statusCode: 400 });
    }
    nextStock = Math.max(0, prevStock + delta);
    qtyProvided = true;
  } else if (stock !== undefined && stock !== null && String(stock).trim() !== '') {
    const parsedStock = parseInt(stock, 10);
    if (!Number.isFinite(parsedStock) || parsedStock < 0) {
      throw Object.assign(new Error('stock must be a non-negative integer.'), { statusCode: 400 });
    }
    nextStock = parsedStock;
    qtyProvided = true;
  }

  let updatedAt = new Date().toISOString();
  if (qtyProvided) {
    if (existing) {
      await conn.execute('UPDATE stocks SET stock = ?, updated_at = NOW() WHERE id = ?', [
        nextStock,
        existing.id,
      ]);
    } else {
      await conn.execute(
        `INSERT INTO stocks (business_id, location_id, product_id, variation_id, stock)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE stock = VALUES(stock), updated_at = NOW()`,
        [bId, locId, pId, vId, nextStock]
      );
    }

    const qtyDelta = nextStock - prevStock;
    const changeType = !existing ? 'Initial' : (qtyDelta >= 0 ? 'Restock' : 'Adjustment');
    const noteText =
      notes ||
      (variationLabel
        ? `Stock updated for ${prod.name} (${variationLabel})`
        : `Stock updated for ${prod.name}`);

    await conn.execute(
      `INSERT INTO stock_movements
         (business_id, location_id, product_id, variation_id, terminal_id, user_id, change_type, quantity_changed, previous_stock, new_stock, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        bId,
        locId,
        pId,
        vId,
        terminalId ?? null,
        userId ?? null,
        changeType,
        qtyDelta,
        prevStock,
        nextStock,
        String(noteText).slice(0, 255),
      ]
    );
  }

  const hasStockRecord = Boolean(existing) || qtyProvided;
  const derivedStatus = deriveStockStatus(effectiveTrackStock, nextStock, hasStockRecord);
  return {
    business_id: bId,
    location_id: locId,
    product_id: pId,
    variation_id: vId,
    product_name: prod.name,
    variation_label: variationLabel,
    sku,
    track_stock: effectiveTrackStock,
    has_stock_record: hasStockRecord,
    stock: hasStockRecord ? nextStock : (effectiveTrackStock ? 0 : null),
    stock_status: effectiveAvailabilityStatus === 'OutOfStock' ? 'OutOfStock' : derivedStatus,
    availability_status: effectiveAvailabilityStatus,
    updated_at: updatedAt,
  };
}

/**
 * Per-order stock availability validation for Offline -> Online batch sync.
 * - Validates newly kitchened-in Offline products, Quick Sale products, and newly added
 *   products (`offline_added_items` / `validation_items`), while excluding already online
 *   kitchened-in `base_items` for open Dine-In orders (`server_order_id > 0`).
 * - Evaluates each order individually in sequence: valid orders decrement an in-memory
 *   working stock copy so cumulative counts across 300+ orders are respected without letting
 *   any single out-of-stock order block subsequent valid orders.
 */
async function validateOfflineSyncBatchStocks(
  runner = db,
  { businessId, locationId = null, orders = [] } = {}
) {
  const bId = businessId ? String(businessId).trim() : '';
  const defaultLocId = await resolveStockLocationId(runner, bId, locationId);
  if (!bId || !defaultLocId) {
    return {
      success: false,
      statusCode: 400,
      message: 'Valid business_id and location_id are required.',
      valid_count: 0,
      invalid_count: 0,
      results: [],
    };
  }

  const list = Array.isArray(orders) ? orders : [];
  if (list.length === 0) {
    return {
      success: true,
      location_id: defaultLocId,
      valid_count: 0,
      invalid_count: 0,
      results: [],
    };
  }

  const normalizeItemsToValidate = async (ord) => {
    const status = String(ord?.order_status || '').trim();
    if (status === 'Cancelled' || status === 'Canceled') return [];

    if (Array.isArray(ord?.validation_items)) {
      return ord.validation_items;
    }

    const serverOrderId = parseInt(ord?.server_order_id ?? ord?.base_server_order_id ?? 0, 10) || 0;
    const rawItems = Array.isArray(ord?.items) ? ord.items : [];
    const addedItems = Array.isArray(ord?.offline_added_items) ? ord.offline_added_items : null;
    if (serverOrderId > 0) {
      if (addedItems !== null) {
        return addedItems;
      }
      if (Array.isArray(ord?.base_items)) {
        const baseCounts = aggregateRequestedItems(ord.base_items);
        const curCounts = aggregateRequestedItems(rawItems);
        const delta = [];
        for (const [k, curQty] of curCounts.entries()) {
          const prevQty = baseCounts.get(k) || 0;
          if (curQty > prevQty) {
            const { productId, variationId } = parseStockTargetKey(k);
            delta.push({
              product_id: productId,
              variation_id: variationId,
              quantity: curQty - prevQty,
            });
          }
        }
        return delta;
      }
      // Fallback for callers that didn't include base_items / offline_added_items:
      // exclude items already saved on the existing server order.
      const [srvRows] = await runner.execute(
        'SELECT product_id, variation_id, quantity FROM order_items WHERE order_id = ?',
        [serverOrderId]
      );
      const srvCounts = aggregateRequestedItems(srvRows);
      const curCounts = aggregateRequestedItems(rawItems);
      const delta = [];
      for (const [k, curQty] of curCounts.entries()) {
        const prevQty = srvCounts.get(k) || 0;
        if (curQty > prevQty) {
          const { productId, variationId } = parseStockTargetKey(k);
          delta.push({
            product_id: productId,
            variation_id: variationId,
            quantity: curQty - prevQty,
          });
        }
      }
      return delta;
    }

    return rawItems;
  };

  // Cache live tracked stocks per location (one fast query batch per location).
  const stockStateByLoc = new Map();
  const loadLocStocks = async (locId) => {
    if (stockStateByLoc.has(locId)) return stockStateByLoc.get(locId);
    const data = await getStocksForLocation(runner, { businessId: bId, locationId: locId });
    const rowByKey = new Map();
    const remainingByKey = new Map();
    const stockRows = Array.isArray(data?.stocks)
      ? data.stocks
      : (Array.isArray(data?.items) ? data.items : []);
    for (const r of stockRows) {
      const key = stockTargetKey(r.product_id, r.variation_id);
      rowByKey.set(key, r);
      if (r.track_stock) {
        remainingByKey.set(key, Number(r.stock || 0));
      }
    }
    const state = { rowByKey, remainingByKey };
    stockStateByLoc.set(locId, state);
    return state;
  };

  const results = [];
  let validCount = 0;
  let invalidCount = 0;

  for (const ord of list) {
    const uuid = String(ord?.client_order_uuid || '').trim();
    const orderLocId = parseInt(ord?.location_id ?? 0, 10) || defaultLocId;
    const rawItemsForStock = await normalizeItemsToValidate(ord);
    const reqMap = aggregateRequestedItems(rawItemsForStock);

    if (reqMap.size === 0) {
      validCount++;
      results.push({
        client_order_uuid: uuid || null,
        valid: true,
        status: 'valid',
        insufficient_items: [],
      });
      continue;
    }

    const locState = await loadLocStocks(orderLocId);
    const insufficientItems = [];
    const trackedDeductions = [];

    for (const [key, reqQty] of reqMap.entries()) {
      const stockRow = locState.rowByKey.get(key);
      if (!stockRow || !stockRow.track_stock) {
        continue;
      }
      const { productId, variationId } = parseStockTargetKey(key);
      const availableStock = Math.max(0, Number(locState.remainingByKey.get(key) ?? 0));
      if (availableStock <= 0 || reqQty > availableStock) {
        insufficientItems.push({
          product_id: productId,
          variation_id: variationId || null,
          product_name: stockRow.product_name || 'Product',
          variation_label: stockRow.variation_label || null,
          sku: stockRow.sku || null,
          requested_stock: reqQty,
          available_stock: availableStock,
          reason: availableStock <= 0 ? 'OUT_OF_STOCK' : 'INSUFFICIENT_STOCK',
        });
      } else {
        trackedDeductions.push({ key, quantity: reqQty });
      }
    }

    if (insufficientItems.length > 0) {
      invalidCount++;
      results.push({
        client_order_uuid: uuid || null,
        valid: false,
        status: 'out_of_stock',
        insufficient_items: insufficientItems,
        message: 'Out of Stock – Please Update Order',
      });
    } else {
      // Reserve from remaining working inventory so subsequent valid orders accurately
      // see remaining stock without letting invalid orders block them.
      for (const d of trackedDeductions) {
        locState.remainingByKey.set(
          d.key,
          Math.max(0, (locState.remainingByKey.get(d.key) ?? 0) - d.quantity)
        );
      }
      validCount++;
      results.push({
        client_order_uuid: uuid || null,
        valid: true,
        status: 'valid',
        insufficient_items: [],
      });
    }
  }

  return {
    success: true,
    location_id: defaultLocId,
    valid_count: validCount,
    invalid_count: invalidCount,
    results,
  };
}

module.exports = {
  InsufficientStockError,
  normalizeVariationId,
  toVariationScopeId,
  stockTargetKey,
  parseStockTargetKey,
  isTrackStockTruthy,
  deriveStockStatus,
  aggregateRequestedItems,
  resolveStockLocationId,
  resolveTrackStockConfigs,
  validateStockAvailability,
  validateOfflineSyncBatchStocks,
  applyTransactionalStockDelta,
  restoreOrderStock,
  getStocksForLocation,
  upsertStockRecord,
};
