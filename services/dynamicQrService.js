const crypto = require('crypto');
const db = require('../config/db');
const { normalizeSmartOrderingBaseUrl } = require('../utils/customerSettingsHelper');

let _schemaReadyPromise = null;

/**
 * Ensures the `dynamic_qr_tokens` table exists for single-session Dine-In QR tokens.
 * Kept separate from Static Table QR (`tables` / GET `/api/tables/:id/qr`).
 */
async function ensureDynamicQrTable() {
  if (!_schemaReadyPromise) {
    _schemaReadyPromise = (async () => {
      await db.query(`
        CREATE TABLE IF NOT EXISTS dynamic_qr_tokens (
          id INT AUTO_INCREMENT PRIMARY KEY,
          token VARCHAR(128) NOT NULL UNIQUE,
          business_id VARCHAR(50) NOT NULL,
          table_id INT NOT NULL,
          order_id INT NULL,
          status ENUM('Active', 'Expired') NOT NULL DEFAULT 'Active',
          created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
          expired_at DATETIME NULL,
          INDEX idx_dqr_token (token),
          INDEX idx_dqr_biz_table (business_id, table_id, status),
          INDEX idx_dqr_order (order_id)
        )
      `);
    })().catch((err) => {
      _schemaReadyPromise = null;
      throw err;
    });
  }
  return _schemaReadyPromise;
}

/**
 * Builds the customer Smart Ordering URL containing a dynamic session token.
 */
function buildDynamicTableQrUrl(baseUrl, tableId, businessId, token, locationId = null) {
  const cleanBase = normalizeSmartOrderingBaseUrl(baseUrl);
  const params = new URLSearchParams();
  params.set('tableId', String(tableId));
  if (businessId) {
    params.set('business_id', String(businessId).trim());
  }
  const parsedLoc = locationId != null ? parseInt(locationId, 10) : NaN;
  if (Number.isFinite(parsedLoc) && parsedLoc > 0) {
    params.set('location_id', String(parsedLoc));
  }
  params.set('token', String(token).trim());
  return `${cleanBase}/?${params.toString()}`;
}

/**
 * Generates and stores a new unique Dynamic QR token for a Dine-In table.
 * Associates the token with `businessId`, `tableId`, and any active order on that table.
 */
async function createDynamicQrToken({ businessId, tableId, orderId = null, locationId = null, runner = db }) {
  await ensureDynamicQrTable();

  const cleanBizId = String(businessId || '').trim();
  const parsedTableId = parseInt(tableId, 10);
  if (!cleanBizId || !Number.isFinite(parsedTableId) || parsedTableId <= 0) {
    throw new Error('Valid businessId and tableId are required to create a dynamic QR token.');
  }

  let resolvedLocId = locationId !== undefined && locationId !== null && Number.isFinite(Number(locationId)) && Number(locationId) > 0
    ? Number(locationId)
    : null;
  if (!resolvedLocId) {
    const [tblRows] = await runner.execute(
      'SELECT location_id FROM tables WHERE id = ? LIMIT 1',
      [parsedTableId]
    );
    if (tblRows.length > 0 && tblRows[0].location_id) {
      resolvedLocId = Number(tblRows[0].location_id);
    }
  }

  let resolvedOrderId = null;
  if (orderId != null) {
    const parsedOrderId = parseInt(orderId, 10);
    if (Number.isFinite(parsedOrderId) && parsedOrderId > 0) {
      const [ordRows] = await runner.execute(
        `SELECT id FROM transactions
         WHERE id = ? AND business_id = ? AND table_id = ?
           AND order_type = 'DineIn' AND order_status IN ('Pending', 'KitchenIn')
         LIMIT 1`,
        [parsedOrderId, cleanBizId, parsedTableId]
      );
      if (ordRows.length > 0) {
        resolvedOrderId = ordRows[0].id;
      }
    }
  }

  // If caller did not pass an active order ID, check whether this table currently has an active Dine-In order
  if (!resolvedOrderId) {
    const [activeOrders] = await runner.execute(
      `SELECT id FROM transactions
       WHERE business_id = ? AND table_id = ? AND order_type = 'DineIn'
         AND order_status IN ('Pending', 'KitchenIn')
       ORDER BY id DESC LIMIT 1`,
      [cleanBizId, parsedTableId]
    );
    if (activeOrders.length > 0) {
      resolvedOrderId = activeOrders[0].id;
    }
  }

  const token = crypto.randomBytes(24).toString('base64url');

  const [result] = await runner.execute(
    `INSERT INTO dynamic_qr_tokens (token, business_id, location_id, table_id, order_id, status)
     VALUES (?, ?, ?, ?, ?, 'Active')`,
    [token, cleanBizId, resolvedLocId, parsedTableId, resolvedOrderId]
  );

  return {
    id: result.insertId,
    token,
    business_id: cleanBizId,
    location_id: resolvedLocId,
    table_id: parsedTableId,
    order_id: resolvedOrderId,
    status: 'Active',
  };
}

/**
 * Validates a Dynamic QR token scanned by a customer.
 * Ensures token exists, matches business/location/table, is still Active, and its linked order has not completed/cancelled.
 */
async function validateDynamicQrToken({ token, businessId = null, tableId = null, locationId = null, runner = db }) {
  await ensureDynamicQrTable();

  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return {
      valid: false,
      expired: false,
      code: 'QR_TOKEN_MISSING',
      statusCode: 400,
      message: 'QR token is required.',
    };
  }

  const [rows] = await runner.execute(
    `SELECT * FROM dynamic_qr_tokens WHERE token = ? LIMIT 1`,
    [cleanToken]
  );

  if (rows.length === 0) {
    return {
      valid: false,
      expired: true,
      code: 'QR_TOKEN_NOT_FOUND',
      statusCode: 404,
      message: 'QR Code Expired. Please Scan a New QR Code.',
    };
  }

  const row = rows[0];
  const tokenBizId = String(row.business_id || '').trim();
  const cleanReqBiz = businessId != null ? String(businessId).trim() : '';
  if (cleanReqBiz && tokenBizId && cleanReqBiz !== tokenBizId) {
    return {
      valid: false,
      expired: false,
      code: 'QR_TOKEN_INVALID',
      statusCode: 403,
      message: 'Invalid QR code for this business.',
    };
  }

  if (tableId != null && String(tableId).trim() !== '') {
    const parsedReqTableId = parseInt(tableId, 10);
    if (!Number.isFinite(parsedReqTableId) || Number(row.table_id) !== parsedReqTableId) {
      return {
        valid: false,
        expired: false,
        code: 'QR_TOKEN_INVALID',
        statusCode: 403,
        message: 'Invalid QR code for this table.',
      };
    }
  }

  if (row.status !== 'Active') {
    return {
      valid: false,
      expired: true,
      code: 'QR_TOKEN_EXPIRED',
      statusCode: 403,
      message: 'QR Code Expired. Please Scan a New QR Code.',
    };
  }

  // Belt-and-suspenders: if associated order already completed/cancelled, mark expired now
  if (row.order_id) {
    let [orderRows] = await runner.execute(
      `SELECT id, order_status FROM orders WHERE id = ? LIMIT 1`,
      [row.order_id]
    );
    if (orderRows.length === 0) {
      [orderRows] = await runner.execute(
        `SELECT id, order_status FROM transactions WHERE id = ? LIMIT 1`,
        [row.order_id]
      );
    }
    if (orderRows.length > 0) {
      const ordStatus = String(orderRows[0].order_status || '').trim();
      if (['Completed', 'Cancelled', 'Canceled', 'Voided'].includes(ordStatus)) {
        await runner.execute(
          `UPDATE dynamic_qr_tokens
             SET status = 'Expired', expired_at = COALESCE(expired_at, NOW())
           WHERE id = ?`,
          [row.id]
        );
        return {
          valid: false,
          expired: true,
          code: 'QR_TOKEN_EXPIRED',
          statusCode: 403,
          message: 'QR Code Expired. Please Scan a New QR Code.',
        };
      }
    }
  }

  // Verify table exists for this business
  const [tableRows] = await runner.execute(
    `SELECT t.id, t.table_name, t.status, t.floor_id, t.business_id, t.location_id, f.name AS floor_name
       FROM tables t
       LEFT JOIN floors f ON t.floor_id = f.id
      WHERE t.id = ? AND t.business_id = ?
      LIMIT 1`,
    [row.table_id, tokenBizId]
  );

  if (tableRows.length === 0) {
    return {
      valid: false,
      expired: true,
      code: 'QR_TOKEN_INVALID',
      statusCode: 404,
      message: 'QR Code Expired. Please Scan a New QR Code.',
    };
  }

  const matchedTable = tableRows[0];
  if (locationId != null && String(locationId).trim() !== '') {
    const parsedReqLoc = parseInt(locationId, 10);
    const effectiveLoc = matchedTable.location_id != null
      ? Number(matchedTable.location_id)
      : (row.location_id != null ? Number(row.location_id) : null);
    if (!Number.isFinite(parsedReqLoc) || parsedReqLoc <= 0 || (effectiveLoc && effectiveLoc !== parsedReqLoc)) {
      return {
        valid: false,
        expired: false,
        code: 'QR_TOKEN_LOCATION_MISMATCH',
        statusCode: 403,
        message: 'QR code does not belong to this location.',
      };
    }
  }

  return {
    valid: true,
    expired: false,
    tokenRow: row,
    table: matchedTable,
  };
}

/**
 * Links active dynamic QR tokens on a table (and the specific token used in checkout)
 * to the created/active order so completion expires them cleanly.
 */
async function bindActiveTokensToOrder({
  businessId,
  tableId,
  orderId,
  token = null,
  runner = db,
}) {
  await ensureDynamicQrTable();

  const cleanBizId = String(businessId || '').trim();
  const parsedTableId = parseInt(tableId, 10);
  const parsedOrderId = parseInt(orderId, 10);
  if (!cleanBizId || !Number.isFinite(parsedTableId) || !Number.isFinite(parsedOrderId)) {
    return;
  }

  if (token && String(token).trim()) {
    await runner.execute(
      `UPDATE dynamic_qr_tokens
         SET order_id = COALESCE(order_id, ?)
       WHERE token = ? AND business_id = ? AND table_id = ? AND status = 'Active'`,
      [parsedOrderId, String(token).trim(), cleanBizId, parsedTableId]
    );
  }

  await runner.execute(
    `UPDATE dynamic_qr_tokens
       SET order_id = ?
     WHERE business_id = ? AND table_id = ? AND order_id IS NULL AND status = 'Active'`,
    [parsedOrderId, cleanBizId, parsedTableId]
  );
}

/**
 * Expires dynamic QR tokens associated with an order (or any active tokens left on a released table).
 */
async function expireTokensForOrder({
  orderId = null,
  businessId = null,
  tableId = null,
  expireAllForReleasedTable = false,
  runner = db,
}) {
  await ensureDynamicQrTable();

  const parsedOrderId = orderId != null ? parseInt(orderId, 10) : null;
  if (parsedOrderId && Number.isFinite(parsedOrderId)) {
    await runner.execute(
      `UPDATE dynamic_qr_tokens
         SET status = 'Expired', expired_at = COALESCE(expired_at, NOW())
       WHERE order_id = ? AND status = 'Active'`,
      [parsedOrderId]
    );
  }

  if (expireAllForReleasedTable && businessId && tableId != null) {
    const parsedTableId = parseInt(tableId, 10);
    if (Number.isFinite(parsedTableId)) {
      await runner.execute(
        `UPDATE dynamic_qr_tokens
           SET status = 'Expired', expired_at = COALESCE(expired_at, NOW())
         WHERE business_id = ? AND table_id = ? AND status = 'Active'`,
        [String(businessId).trim(), parsedTableId]
      );
    }
  }
}

module.exports = {
  ensureDynamicQrTable,
  buildDynamicTableQrUrl,
  createDynamicQrToken,
  validateDynamicQrToken,
  bindActiveTokensToOrder,
  expireTokensForOrder,
};
