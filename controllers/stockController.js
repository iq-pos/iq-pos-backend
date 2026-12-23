const db = require('../config/db');
const stockService = require('../services/stockService');
const {
  resolveTargetLocationIdFromReq,
  validateLocationIdsForBusiness,
  getEntityLocationIds,
} = require('../utils/locationValidator');
const { markProductUpdatedForAllTerminals } = require('../utils/productSyncTracker');

function getBusinessId(req) {
  return String(
    req.businessId ||
      req.user?.business_id ||
      req.headers?.['x-business-id'] ||
      req.query?.business_id ||
      req.body?.business_id ||
      ''
  ).trim();
}

function getTerminalId(req) {
  const raw =
    req.headers?.['x-terminal-id'] ??
    req.body?.terminal_id ??
    req.query?.terminal_id;
  if (raw === undefined || raw === null || raw === '') return null;
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * GET /api/stocks
 * Returns stock quantities exclusively from the centralized `stocks` table
 * joined with product/variation metadata and existing `track_stock` flags.
 */
async function getStocks(req, res) {
  try {
    const businessId = getBusinessId(req);
    const requestedLocId = resolveTargetLocationIdFromReq(req);
    const locationId = await stockService.resolveStockLocationId(db, businessId, requestedLocId);

    if (!businessId || !locationId) {
      return res.status(400).json({
        success: false,
        message: 'Valid business_id and location_id are required.',
      });
    }

    const locCheck = await validateLocationIdsForBusiness(businessId, [locationId], {
      requireActive: false,
      user: req.user || null,
    });
    if (!locCheck.valid) {
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }

    const search = req.query?.search ? String(req.query.search) : '';
    const category = req.query?.category ? String(req.query.category) : '';
    const result = await stockService.getStocksForLocation(db, {
      businessId,
      locationId,
      search,
      category,
    });

    const lowLimit = parseInt(req.query?.low_limit, 10) || 10;
    let inStockCount = 0;
    let lowStockCount = 0;
    let outOfStockCount = 0;
    let untrackableCount = 0;

    for (const s of result.stocks) {
      const isManuallyOut =
        s.availability_status === 'OutOfStock' || s.stock_status === 'OutOfStock';
      if (!s.track_stock) {
        if (isManuallyOut) {
          outOfStockCount++;
        } else {
          untrackableCount++;
        }
      } else if (isManuallyOut || !s.has_stock_record || (s.stock ?? 0) <= 0) {
        outOfStockCount++;
      } else if (s.stock <= lowLimit) {
        lowStockCount++;
      } else {
        inStockCount++;
      }
    }

    return res.status(200).json({
      success: true,
      business_id: businessId,
      location_id: result.locationId,
      stocks: result.stocks,
      summary: {
        total: result.stocks.length,
        in_stock: inStockCount,
        low_stock: lowStockCount,
        out_of_stock: outOfStockCount,
        untrackable: untrackableCount,
      },
    });
  } catch (error) {
    console.error('getStocks error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to load stock records.',
    });
  }
}

/**
 * POST /api/stocks/validate
 * Pre-order validation endpoint.
 * Expects `{ location_id?, exclude_order_id?, items: [{ product_id, variation_id?, stock }] }`
 * where `stock` is the requested quantity (NOT a stock record ID).
 */
async function validateStocks(req, res) {
  try {
    const businessId = getBusinessId(req);
    const requestedLocId = resolveTargetLocationIdFromReq(req);
    const locationId = await stockService.resolveStockLocationId(db, businessId, requestedLocId);

    if (!businessId || !locationId) {
      return res.status(400).json({
        success: false,
        message: 'Valid business_id and location_id are required.',
      });
    }

    const items = Array.isArray(req.body?.items) ? req.body.items : [];
    const excludeOrderId = req.body?.exclude_order_id ?? req.body?.excludeOrderId ?? null;

    const validation = await stockService.validateStockAvailability(db, {
      businessId,
      locationId,
      items,
      excludeOrderId,
    });

    if (!validation.valid) {
      return res.status(validation.statusCode || 409).json({
        success: false,
        valid: false,
        code: 'OUT_OF_STOCK',
        message:
          validation.message ||
          'Some items are out of stock or have insufficient quantity.',
        insufficient_items: validation.insufficient_items || [],
      });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      location_id: locationId,
      insufficient_items: [],
    });
  } catch (error) {
    console.error('validateStocks error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to validate stock availability.',
    });
  }
}

/**
 * PUT /api/stocks  &  PATCH /api/stocks/adjust
 * Adds or updates stock quantity strictly inside the `stocks` table
 * (never mutating `products`, `product_locations.stock`, or `product_variation_locations.stock`).
 */
async function upsertStock(req, res) {
  const conn = await db.getConnection();
  try {
    const businessId = getBusinessId(req);
    const requestedLocId = resolveTargetLocationIdFromReq(req);
    const locationId = await stockService.resolveStockLocationId(conn, businessId, requestedLocId);

    const productId = parseInt(req.body?.product_id ?? req.body?.productId, 10);
    const variationId = stockService.normalizeVariationId(
      req.body?.variation_id ?? req.body?.variationId
    );

    if (!businessId || !locationId || !Number.isFinite(productId) || productId <= 0) {
      conn.release();
      return res.status(400).json({
        success: false,
        message: 'Valid business_id, location_id, and product_id are required.',
      });
    }

    const locCheck = await validateLocationIdsForBusiness(businessId, [locationId], {
      requireActive: false,
      user: req.user || null,
    });
    if (!locCheck.valid) {
      conn.release();
      return res.status(locCheck.statusCode || 400).json({
        success: false,
        message: locCheck.message,
      });
    }

    if (req.user?.role === 'Staff') {
      const prodLocIds = await getEntityLocationIds(db, 'product_locations', 'product_id', productId);
      if (
        prodLocIds.length > 0 &&
        !prodLocIds.some((lid) => (req.allowedLocationIds || []).includes(lid))
      ) {
        conn.release();
        return res.status(403).json({
          success: false,
          message: 'Forbidden: Product outside your authorized locations.',
        });
      }
    }

    const stock = req.body?.stock !== undefined ? req.body.stock : req.body?.new_stock;
    const adjustment = req.body?.adjustment;
    const trackStock = req.body?.track_stock;
    const stockStatus = req.body?.stock_status ?? req.body?.stockStatus;
    const notes = req.body?.notes;
    const terminalId = getTerminalId(req);

    await conn.beginTransaction();
    const record = await stockService.upsertStockRecord(conn, {
      businessId,
      locationId,
      productId,
      variationId,
      stock,
      adjustment,
      trackStock,
      stockStatus,
      terminalId,
      userId: req.user?.id ?? null,
      notes,
    });
    await conn.commit();

    // Emit catalog delta sync tracking when track_stock or availability stock_status changed
    if (
      (trackStock !== undefined && trackStock !== null) ||
      (stockStatus !== undefined && stockStatus !== null)
    ) {
      try {
        await markProductUpdatedForAllTerminals(productId, businessId, 'updated', {
          excludeTerminalId: terminalId,
          locationIds: [locationId],
        });
      } catch (_) {}
    }

    return res.status(200).json({
      success: true,
      message: 'Stock updated successfully.',
      data: record,
    });
  } catch (error) {
    try { await conn.rollback(); } catch (_) {}
    const status = error.statusCode || 500;
    if (status < 500) {
      return res.status(status).json({
        success: false,
        message: error.message,
      });
    }
    console.error('upsertStock error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to update stock record.',
    });
  } finally {
    conn.release();
  }
}

async function validateOfflineSyncStocks(req, res) {
  try {
    const businessId = getBusinessId(req);
    const requestedLocId = resolveTargetLocationIdFromReq(req);
    const locationId = await stockService.resolveStockLocationId(db, businessId, requestedLocId);

    if (!businessId || !locationId) {
      return res.status(400).json({
        success: false,
        message: 'Valid business_id and location_id are required.',
      });
    }

    const orders = Array.isArray(req.body?.orders) ? req.body.orders : [];
    const result = await stockService.validateOfflineSyncBatchStocks(db, {
      businessId,
      locationId,
      orders,
    });

    if (!result.success) {
      return res.status(result.statusCode || 400).json(result);
    }

    return res.status(200).json(result);
  } catch (error) {
    console.error('validateOfflineSyncStocks error:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to validate offline sync order stocks.',
      error: error.message,
    });
  }
}

module.exports = {
  getStocks,
  validateStocks,
  validateOfflineSyncStocks,
  upsertStock,
};
